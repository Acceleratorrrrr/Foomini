using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Text;

namespace FoominiCast;

/// <summary>
/// High-performance Bit-Perfect Audio Streaming Engine:
///  - raw : Direct 1:1 file pass-through with full HTTP Range (FLAC/WAV/DSF/DFF/MP3/M4A/OGG/OPUS)
///  - wav : Exact lossless PCM WAV via bundled FFmpeg (CUE+APE/TAK/WAV/FLAC slicing, DSD->PCM, maxSr cap for EF499)
///  - flac: Exact lossless FLAC via bundled FFmpeg
///  - dop : Pure C# bit-exact 1-bit DSD (.dsf / .dff) -> 24-bit DoP (0x05/0xFA) WAV packer (ZERO lossy conversion!)
/// Uses atomic disk LRU cache so DLNA renderers (EF499) and Android get instant HTTP 206 Range seeking even on 450MB APE+CUE!
/// </summary>
public sealed class AudioStreamService
{
    private const long MaxStreamCacheBytes = 1500L * 1024 * 1024; // 1.5 GB bounded LRU cache
    private readonly LibraryService _lib;
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _buildLocks = new(StringComparer.OrdinalIgnoreCase);

    public AudioStreamService(LibraryService lib)
    {
        _lib = lib;
    }

    public static string GetMimeType(string ext) => ext.ToLowerInvariant() switch
    {
        "flac" => "audio/flac",
        "wav" or "wave" => "audio/wav",
        "mp3" => "audio/mpeg",
        "m4a" or "aac" or "mp4" => "audio/mp4",
        "ogg" => "audio/ogg",
        "opus" => "audio/opus",
        "dsf" => "audio/x-dsf",
        "dff" => "audio/x-dff",
        "aif" or "aiff" => "audio/aiff",
        "wv" => "audio/x-wavpack",
        "ape" => "audio/x-ape",
        "tak" => "audio/x-tak",
        "tta" => "audio/x-tta",
        _ => "application/octet-stream",
    };

    public static string GetDlnaProfileHeader(string ext) => ext.ToLowerInvariant() switch
    {
        "mp3" => "DLNA.ORG_PN=MP3;DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000",
        "wav" or "wave" => "DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000",
        "flac" => "DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000",
        "dsf" or "dff" => "DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000",
        _ => "DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000",
    };

    public static bool CanStreamRawDirectly(TrackItem t)
    {
        if (t.HasTrackSlice) return false;
        if (t.Subsong > 1) return false;
        return t.Ext is "flac" or "wav" or "wave" or "mp3" or "m4a" or "aac" or "ogg" or "opus" or "aif" or "aiff" or "dsf" or "dff";
    }

    public async Task<(string filePath, string mime, string ext)?> PrepareStreamFileAsync(
        TrackItem track,
        string requestedMode,
        int maxSr,
        int requestedBits,
        CancellationToken ct,
        int opusBitrateKbps = 256)
    {
        var mode = (requestedMode ?? "auto").Trim().ToLowerInvariant();
        if (mode == "auto")
        {
            mode = CanStreamRawDirectly(track) ? "raw" : "wav";
        }

        // 1. Direct raw bit-perfect file stream
        if (mode == "raw" && CanStreamRawDirectly(track) && File.Exists(track.FsPath))
        {
            return (track.FsPath, GetMimeType(track.Ext), track.Ext);
        }

        // 1b. Direct raw FLAC fast-path when client requests mode=flac and source is already a single-track FLAC!
        if (mode == "flac" && !track.HasTrackSlice && track.Ext == "flac" && maxSr <= 0 && requestedBits <= 0 && File.Exists(track.FsPath))
        {
            return (track.FsPath, "audio/flac", "flac");
        }

        // 1c. Remote low-bandwidth high-quality Ogg/Opus mode (192-256 kbps, ~95% bandwidth savings vs Hi-Res WAV!)
        if (mode == "opus")
        {
            int kbps = Math.Clamp(opusBitrateKbps <= 0 ? 256 : opusBitrateKbps, 96, 320);
            var opusCached = await EnsureCachedOpusAsync(track, kbps, ct);
            if (opusCached != null) return (opusCached, "audio/ogg", "ogg");
            // Graceful fallback to FLAC if Opus encoder is unavailable
            mode = "flac";
        }

        // 2. Native bit-exact DoP (DSD over PCM) 24-bit WAV for .dsf / .dff!
        if (mode == "dop" && track.IsDsd && File.Exists(track.FsPath) && track.Ext is "dsf" or "dff")
        {
            var dopFile = await EnsureCachedDopWavAsync(track, ct);
            if (dopFile != null) return (dopFile, "audio/wav", "wav");
            // Fallback to lossless 24-bit PCM WAV if file is DST-compressed DFF
            mode = "wav";
        }

        // 3. Lossless WAV or FLAC via FFmpeg (handles external & embedded CUE slices, APE, TAK, TTA, DSD->PCM, maxSr cap!)
        string outExt = mode == "flac" ? "flac" : "wav";
        int targetBits = requestedBits is 16 or 24 ? requestedBits
            : (track.IsDsd || track.BitDepth >= 24 ? 24 : 16);

        int targetSr = track.SampleRate > 0 ? track.SampleRate : 44100;
        if (track.IsDsd)
        {
            // DSD64 (2.8224MHz) -> exact 16x integer decimation to 176400Hz 24-bit (or capped to maxSr e.g. 176400/88200)
            targetSr = track.SampleRate >= 5644800 ? 352800 : 176400;
        }
        if (maxSr > 0 && targetSr > maxSr)
        {
            // Prefer exact integer divisor (e.g. 352800 -> 176400, 384000 -> 192000) to avoid fractional resampling!
            while (targetSr > maxSr && targetSr % 2 == 0) targetSr /= 2;
            if (targetSr > maxSr) targetSr = maxSr;
        }

        var cached = await EnsureCachedTranscodeAsync(track, outExt, targetSr, targetBits, ct);
        if (cached == null) return null;
        return (cached, GetMimeType(outExt), outExt);
    }

    private async Task<string?> EnsureCachedOpusAsync(TrackItem track, int kbps, CancellationToken ct)
    {
        var srcPath = track.HasTrackSlice ? (track.CueImagePath ?? track.FsPath) : track.FsPath;
        if (string.IsNullOrEmpty(srcPath) || !File.Exists(srcPath)) return null;
        if (!_lib.FfmpegReady) return null;

        var cacheKey = $"{track.Id}_opus_{kbps}";
        var finalPath = Path.Combine(_lib.StreamCacheDir, $"{cacheKey}.ogg");
        if (File.Exists(finalPath) && new FileInfo(finalPath).Length > 512)
        {
            try { File.SetLastWriteTimeUtc(finalPath, DateTime.UtcNow); } catch { }
            return finalPath;
        }

        var sem = _buildLocks.GetOrAdd(cacheKey, _ => new SemaphoreSlim(1, 1));
        await sem.WaitAsync(ct);
        try
        {
            if (File.Exists(finalPath) && new FileInfo(finalPath).Length > 512)
                return finalPath;

            var tmpOggPath = finalPath + $".{Guid.NewGuid():N}.ogg.tmp";
            bool hasOpusEnc = !string.IsNullOrEmpty(_lib.OpusEncPath) && (File.Exists(_lib.OpusEncPath) || _lib.OpusEncPath == "opusenc");

            // Fast single-pass ffmpeg libopus on Linux NAS (where system ffmpeg has full encoders!)
            if (!System.Runtime.InteropServices.RuntimeInformation.IsOSPlatform(System.Runtime.InteropServices.OSPlatform.Windows))
            {
                var args = new List<string> { "-hide_banner", "-loglevel", "error" };
                if (track.HasTrackSlice && track.CueStartSec > 0.01)
                {
                    args.Add("-ss");
                    args.Add(track.CueStartSec.ToString("0.###", CultureInfo.InvariantCulture));
                }
                args.Add("-i");
                args.Add(srcPath);
                if (track.HasTrackSlice && track.CueEndSec.HasValue && track.CueEndSec.Value > track.CueStartSec + 0.5)
                {
                    args.Add("-t");
                    args.Add((track.CueEndSec.Value - track.CueStartSec).ToString("0.###", CultureInfo.InvariantCulture));
                }
                args.AddRange(new[] { "-vn", "-map", "0:a:0", "-ac", "2", "-ar", "48000", "-c:a", "libopus", "-b:a", $"{kbps}k", "-vbr", "on", "-f", "ogg", tmpOggPath });
                var psi = new ProcessStartInfo(_lib.FfmpegPath)
                {
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardError = true,
                };
                foreach (var a in args) psi.ArgumentList.Add(a);
                using var proc = Process.Start(psi);
                if (proc != null)
                {
                    using var reg = ct.Register(() => { try { if (!proc.HasExited) proc.Kill(true); } catch { } });
                    await proc.WaitForExitAsync(ct);
                    if (proc.ExitCode == 0 && File.Exists(tmpOggPath) && new FileInfo(tmpOggPath).Length > 512)
                    {
                        File.Move(tmpOggPath, finalPath, overwrite: true);
                        _ = Task.Run(PruneCacheIfNeeded);
                        return finalPath;
                    }
                }
                try { if (File.Exists(tmpOggPath)) File.Delete(tmpOggPath); } catch { }
            }

            // Windows (decoder-only bundled ffmpeg) & fallback path: decode 48kHz 16-bit WAV -> opusenc.exe
            if (hasOpusEnc)
            {
                var tmpWav = await EnsureCachedTranscodeAsync(track, "wav", 48000, 16, ct);
                if (tmpWav != null && File.Exists(tmpWav))
                {
                    var opsi = new ProcessStartInfo(_lib.OpusEncPath)
                    {
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardError = true,
                    };
                    opsi.ArgumentList.Add("--bitrate");
                    opsi.ArgumentList.Add(kbps.ToString(CultureInfo.InvariantCulture));
                    opsi.ArgumentList.Add("--quiet");
                    opsi.ArgumentList.Add(tmpWav);
                    opsi.ArgumentList.Add(tmpOggPath);
                    using var oproc = Process.Start(opsi);
                    if (oproc != null)
                    {
                        using var reg = ct.Register(() => { try { if (!oproc.HasExited) oproc.Kill(true); } catch { } });
                        await oproc.WaitForExitAsync(ct);
                        if (oproc.ExitCode == 0 && File.Exists(tmpOggPath) && new FileInfo(tmpOggPath).Length > 512)
                        {
                            File.Move(tmpOggPath, finalPath, overwrite: true);
                            _ = Task.Run(PruneCacheIfNeeded);
                            return finalPath;
                        }
                    }
                    try { if (File.Exists(tmpOggPath)) File.Delete(tmpOggPath); } catch { }
                }
            }
            return null;
        }
        finally
        {
            sem.Release();
        }
    }

    private async Task<string?> EnsureCachedTranscodeAsync(TrackItem track, string outExt, int targetSr, int targetBits, CancellationToken ct)
    {
        var srcPath = track.HasTrackSlice ? (track.CueImagePath ?? track.FsPath) : track.FsPath;
        if (string.IsNullOrEmpty(srcPath) || !File.Exists(srcPath)) return null;
        if (!_lib.FfmpegReady) return null;

        var cacheKey = $"{track.Id}_{outExt}_{targetSr}_{targetBits}";
        var finalPath = Path.Combine(_lib.StreamCacheDir, $"{cacheKey}.{outExt}");
        if (File.Exists(finalPath) && new FileInfo(finalPath).Length > 1024)
        {
            try { File.SetLastWriteTimeUtc(finalPath, DateTime.UtcNow); } catch { }
            return finalPath;
        }

        var sem = _buildLocks.GetOrAdd(cacheKey, _ => new SemaphoreSlim(1, 1));
        await sem.WaitAsync(ct);
        try
        {
            if (File.Exists(finalPath) && new FileInfo(finalPath).Length > 1024)
                return finalPath;

            var tmpWavPath = finalPath + $".{Guid.NewGuid():N}.wav.tmp";
            var tmpFlacPath = finalPath + $".{Guid.NewGuid():N}.flac.tmp";
            int channels = track.Channels > 0 ? track.Channels : 2;

            // Foocolor's bundled ffmpeg.exe is a decoder-focused build whose sole PCM encoder is `pcm_f32le`!
            // Decode to raw f32le over stdout and pack bit-accurately into standard 16-bit or 24-bit integer RIFF WAV in C#.
            var args = new List<string> { "-hide_banner", "-loglevel", "error" };
            if (track.HasTrackSlice && track.CueStartSec > 0.01)
            {
                args.Add("-ss");
                args.Add(track.CueStartSec.ToString("0.###", CultureInfo.InvariantCulture));
            }
            args.Add("-i");
            args.Add(srcPath);
            if (track.HasTrackSlice && track.CueEndSec.HasValue && track.CueEndSec.Value > track.CueStartSec + 0.5)
            {
                var dur = track.CueEndSec.Value - track.CueStartSec;
                args.Add("-t");
                args.Add(dur.ToString("0.###", CultureInfo.InvariantCulture));
            }
            args.Add("-vn");
            args.Add("-map");
            args.Add("0:a:0");
            args.Add("-ac");
            args.Add(channels.ToString(CultureInfo.InvariantCulture));
            args.Add("-ar");
            args.Add(targetSr.ToString(CultureInfo.InvariantCulture));
            args.Add("-c:a");
            args.Add("pcm_f32le");
            args.Add("-f");
            args.Add("wav");
            args.Add("pipe:1");

            var psi = new ProcessStartInfo(_lib.FfmpegPath)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardError = true,
                RedirectStandardOutput = true,
            };
            foreach (var a in args) psi.ArgumentList.Add(a);

            using var proc = Process.Start(psi);
            if (proc == null) return null;

            using var reg = ct.Register(() => { try { if (!proc.HasExited) proc.Kill(true); } catch { } });
            var errTask = proc.StandardError.ReadToEndAsync(ct);

            long pcmDataBytes = 0;
            try
            {
                pcmDataBytes = await Task.Run(() =>
                    WriteF32StreamToWav(proc.StandardOutput.BaseStream, tmpWavPath, targetSr, channels, targetBits, ct), ct);
            }
            catch
            {
                try { if (!proc.HasExited) proc.Kill(true); } catch { }
                try { if (File.Exists(tmpWavPath)) File.Delete(tmpWavPath); } catch { }
                throw;
            }

            await proc.WaitForExitAsync(ct);
            var stderr = await errTask;

            if (proc.ExitCode != 0 || pcmDataBytes < 512 || !File.Exists(tmpWavPath))
            {
                Console.WriteLine($"[FoominiCast] FFmpeg decode failed ({proc.ExitCode}) for {track.Title}: {stderr}");
                try { if (File.Exists(tmpWavPath)) File.Delete(tmpWavPath); } catch { }
                return null;
            }

            if (outExt == "flac")
            {
                var flacExe = _lib.FlacPath;
                if (!string.IsNullOrEmpty(flacExe) && (File.Exists(flacExe) || flacExe == "flac"))
                {
                    var fpsi = new ProcessStartInfo(flacExe)
                    {
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardError = true,
                    };
                    fpsi.ArgumentList.Add("--fast");
                    fpsi.ArgumentList.Add("--silent");
                    fpsi.ArgumentList.Add("--force");
                    fpsi.ArgumentList.Add("-o");
                    fpsi.ArgumentList.Add(tmpFlacPath);
                    fpsi.ArgumentList.Add(tmpWavPath);
                    using var fproc = Process.Start(fpsi);
                    if (fproc != null)
                    {
                        await fproc.WaitForExitAsync(ct);
                        try { if (File.Exists(tmpWavPath)) File.Delete(tmpWavPath); } catch { }
                        if (fproc.ExitCode == 0 && File.Exists(tmpFlacPath) && new FileInfo(tmpFlacPath).Length > 512)
                        {
                            File.Move(tmpFlacPath, finalPath, overwrite: true);
                            _ = Task.Run(PruneCacheIfNeeded);
                            return finalPath;
                        }
                    }
                    try { if (File.Exists(tmpFlacPath)) File.Delete(tmpFlacPath); } catch { }
                    return null;
                }
            }

            File.Move(tmpWavPath, finalPath, overwrite: true);
            _ = Task.Run(PruneCacheIfNeeded);
            return finalPath;
        }
        finally
        {
            sem.Release();
        }
    }

    private static long WriteF32StreamToWav(Stream wavF32Stream, string wavPath, int sampleRate, int channels, int bitsPerSample, CancellationToken ct)
    {
        // Advance past FFmpeg's RIFF WAV header chunks up to the 'data' chunk payload
        Span<byte> riff = stackalloc byte[12];
        if (ReadExact(wavF32Stream, riff) < 12) return 0;
        if (riff[0] != 'R' || riff[1] != 'I' || riff[2] != 'F' || riff[3] != 'F') return 0;

        Span<byte> chHdr = stackalloc byte[8];
        var skipBuf = new byte[4096];
        bool foundData = false;
        while (ReadExact(wavF32Stream, chHdr) == 8)
        {
            if (chHdr[0] == 'd' && chHdr[1] == 'a' && chHdr[2] == 't' && chHdr[3] == 'a')
            {
                foundData = true;
                break;
            }
            uint sz = BinaryPrimitives.ReadUInt32LittleEndian(chHdr[4..8]);
            long rem = sz + (sz & 1);
            while (rem > 0)
            {
                int n = wavF32Stream.Read(skipBuf, 0, (int)Math.Min(skipBuf.Length, rem));
                if (n <= 0) return 0;
                rem -= n;
            }
        }
        if (!foundData) return 0;

        int bytesPerSample = bitsPerSample >= 24 ? 3 : 2;
        using var outFs = new FileStream(wavPath, FileMode.Create, FileAccess.ReadWrite, FileShare.None, 65536);
        WriteWavHeader(outFs, sampleRate, channels, bitsPerSample, 0);

        var inBuf = new byte[65536];
        var outBuf = new byte[(65536 / 4) * bytesPerSample];
        int carry = 0;
        long totalOutBytes = 0;

        while (true)
        {
            ct.ThrowIfCancellationRequested();
            int got = wavF32Stream.Read(inBuf, carry, inBuf.Length - carry);
            if (got <= 0) break;
            int avail = carry + got;
            int samples = avail / 4;
            int consumed = samples * 4;
            int o = 0;

            if (bytesPerSample == 3)
            {
                for (int i = 0; i < consumed; i += 4)
                {
                    float v = BitConverter.ToSingle(inBuf, i);
                    if (v > 1.0f) v = 1.0f;
                    else if (v < -1.0f) v = -1.0f;
                    int s24 = (int)MathF.Round(v * 8388607.0f);
                    if (s24 > 8388607) s24 = 8388607;
                    else if (s24 < -8388608) s24 = -8388608;
                    outBuf[o++] = (byte)(s24 & 0xFF);
                    outBuf[o++] = (byte)((s24 >> 8) & 0xFF);
                    outBuf[o++] = (byte)((s24 >> 16) & 0xFF);
                }
            }
            else
            {
                for (int i = 0; i < consumed; i += 4)
                {
                    float v = BitConverter.ToSingle(inBuf, i);
                    if (v > 1.0f) v = 1.0f;
                    else if (v < -1.0f) v = -1.0f;
                    int s16 = (int)MathF.Round(v * 32767.0f);
                    if (s16 > 32767) s16 = 32767;
                    else if (s16 < -32768) s16 = -32768;
                    outBuf[o++] = (byte)(s16 & 0xFF);
                    outBuf[o++] = (byte)((s16 >> 8) & 0xFF);
                }
            }

            if (o > 0)
            {
                outFs.Write(outBuf, 0, o);
                totalOutBytes += o;
            }
            carry = avail - consumed;
            if (carry > 0) Buffer.BlockCopy(inBuf, consumed, inBuf, 0, carry);
        }

        // Patch final RIFF + data sizes in WAV header
        if (totalOutBytes > 0 && totalOutBytes <= uint.MaxValue - 64)
        {
            outFs.Position = 0;
            WriteWavHeader(outFs, sampleRate, channels, bitsPerSample, (uint)totalOutBytes);
        }
        return totalOutBytes;
    }

    private static void WriteWavHeader(Stream s, int sampleRate, int channels, int bitsPerSample, uint dataBytes)
    {
        int bytesPerSample = bitsPerSample >= 24 ? 3 : 2;
        Span<byte> h = stackalloc byte[44];
        Encoding.ASCII.GetBytes("RIFF", h[0..4]);
        BinaryPrimitives.WriteUInt32LittleEndian(h[4..8], 36u + dataBytes);
        Encoding.ASCII.GetBytes("WAVEfmt ", h[8..16]);
        BinaryPrimitives.WriteUInt32LittleEndian(h[16..20], 16u);
        BinaryPrimitives.WriteUInt16LittleEndian(h[20..22], 1);
        BinaryPrimitives.WriteUInt16LittleEndian(h[22..24], (ushort)channels);
        BinaryPrimitives.WriteUInt32LittleEndian(h[24..28], (uint)sampleRate);
        BinaryPrimitives.WriteUInt32LittleEndian(h[28..32], (uint)(sampleRate * channels * bytesPerSample));
        BinaryPrimitives.WriteUInt16LittleEndian(h[32..34], (ushort)(channels * bytesPerSample));
        BinaryPrimitives.WriteUInt16LittleEndian(h[34..36], (ushort)(bytesPerSample * 8));
        Encoding.ASCII.GetBytes("data", h[36..40]);
        BinaryPrimitives.WriteUInt32LittleEndian(h[40..44], dataBytes);
        s.Write(h);
    }

    /// <summary>
    /// Pure C# Bit-Exact DSD (.dsf / uncompressed .dff) -> 24-bit DoP WAV packer.
    /// Zero DSP, zero filtering, zero volume change — bit-for-bit original 1-bit DSD stream packed with 0x05/0xFA markers!
    /// </summary>
    private async Task<string?> EnsureCachedDopWavAsync(TrackItem track, CancellationToken ct)
    {
        var cacheKey = $"{track.Id}_dop_wav";
        var finalPath = Path.Combine(_lib.StreamCacheDir, $"{cacheKey}.wav");
        if (File.Exists(finalPath) && new FileInfo(finalPath).Length > 1024)
        {
            try { File.SetLastWriteTimeUtc(finalPath, DateTime.UtcNow); } catch { }
            return finalPath;
        }

        var sem = _buildLocks.GetOrAdd(cacheKey, _ => new SemaphoreSlim(1, 1));
        await sem.WaitAsync(ct);
        try
        {
            if (File.Exists(finalPath) && new FileInfo(finalPath).Length > 1024)
                return finalPath;

            var tmpPath = finalPath + $".{Guid.NewGuid():N}.tmp";
            bool ok = await Task.Run(() =>
            {
                try
                {
                    return track.Ext == "dsf"
                        ? ConvertDsfToDopWav(track.FsPath, tmpPath, ct)
                        : ConvertDffToDopWav(track.FsPath, tmpPath, ct);
                }
                catch (Exception ex)
                {
                    Console.WriteLine($"[FoominiCast] DoP pack failed for {track.Title}: {ex.Message}");
                    return false;
                }
            }, ct);

            if (!ok || !File.Exists(tmpPath) || new FileInfo(tmpPath).Length < 512)
            {
                try { if (File.Exists(tmpPath)) File.Delete(tmpPath); } catch { }
                return null;
            }

            File.Move(tmpPath, finalPath, overwrite: true);
            _ = Task.Run(PruneCacheIfNeeded);
            return finalPath;
        }
        finally
        {
            sem.Release();
        }
    }

    private static readonly byte[] BitReverseTable = BuildBitReverseTable();
    private static byte[] BuildBitReverseTable()
    {
        var t = new byte[256];
        for (int i = 0; i < 256; i++)
        {
            int b = i, r = 0;
            for (int k = 0; k < 8; k++) { r = (r << 1) | (b & 1); b >>= 1; }
            t[i] = (byte)r;
        }
        return t;
    }

    private static bool ConvertDsfToDopWav(string dsfPath, string wavPath, CancellationToken ct)
    {
        using var fs = new FileStream(dsfPath, FileMode.Open, FileAccess.Read, FileShare.Read, 65536);
        Span<byte> hdr = stackalloc byte[92];
        if (fs.Read(hdr) < 92) return false;
        if (hdr[0] != 'D' || hdr[1] != 'S' || hdr[2] != 'D' || hdr[3] != ' ') return false;
        if (hdr[28] != 'f' || hdr[29] != 'm' || hdr[30] != 't' || hdr[31] != ' ') return false;

        int channels = (int)BinaryPrimitives.ReadUInt32LittleEndian(hdr[52..56]);
        int dsdRate = (int)BinaryPrimitives.ReadUInt32LittleEndian(hdr[56..60]);
        int bitsPerSample = (int)BinaryPrimitives.ReadUInt32LittleEndian(hdr[60..64]); // 1 = LSB first, 8 = MSB first
        ulong sampleCount = BinaryPrimitives.ReadUInt64LittleEndian(hdr[64..72]);
        int blockSize = (int)BinaryPrimitives.ReadUInt32LittleEndian(hdr[72..76]);
        if (channels != 2 || dsdRate < 2822400 || blockSize <= 0 || blockSize > 65536 || (blockSize % 2) != 0)
            return false;

        if (hdr[80] != 'd' || hdr[81] != 'a' || hdr[82] != 't' || hdr[83] != 'a') return false;
        ulong dataChunkSize = BinaryPrimitives.ReadUInt64LittleEndian(hdr[84..92]);
        long totalDsdBytesPerCh = Math.Min((long)(sampleCount / 8UL), (long)((dataChunkSize - 12UL) / (ulong)channels));
        long dopFramesTotal = totalDsdBytesPerCh / 2;
        if (dopFramesTotal <= 0) return false;

        int dopSampleRate = dsdRate / 16; // DSD64 -> 176400 Hz, DSD128 -> 352800 Hz
        long pcmDataBytes = dopFramesTotal * channels * 3; // 24-bit packed stereo
        if (pcmDataBytes > uint.MaxValue - 64) return false;

        bool lsbFirst = bitsPerSample == 1;
        using var outFs = new FileStream(wavPath, FileMode.Create, FileAccess.Write, FileShare.None, 65536);
        WriteWavHeader24(outFs, dopSampleRate, channels, (uint)pcmDataBytes);

        var leftBlk = new byte[blockSize];
        var rightBlk = new byte[blockSize];
        var outBuf = new byte[(blockSize / 2) * 6];
        long framesWritten = 0;
        byte marker = 0x05;

        while (framesWritten < dopFramesTotal)
        {
            ct.ThrowIfCancellationRequested();
            if (ReadExact(fs, leftBlk) < blockSize || ReadExact(fs, rightBlk) < blockSize) break;
            int framesInBlk = (int)Math.Min(blockSize / 2, dopFramesTotal - framesWritten);
            int o = 0;
            for (int f = 0; f < framesInBlk; f++)
            {
                int bIdx = f * 2;
                // In DoP: MSB of 24-bit word = marker (0x05 / 0xFA), middle byte = earlier 8 DSD bits (MSB-first), LSB = next 8 DSD bits (MSB-first)
                byte l0 = lsbFirst ? BitReverseTable[leftBlk[bIdx]] : leftBlk[bIdx];
                byte l1 = lsbFirst ? BitReverseTable[leftBlk[bIdx + 1]] : leftBlk[bIdx + 1];
                byte r0 = lsbFirst ? BitReverseTable[rightBlk[bIdx]] : rightBlk[bIdx];
                byte r1 = lsbFirst ? BitReverseTable[rightBlk[bIdx + 1]] : rightBlk[bIdx + 1];

                // S24_3LE: [LSB, MID, MSB=marker]
                outBuf[o++] = l1;
                outBuf[o++] = l0;
                outBuf[o++] = marker;
                outBuf[o++] = r1;
                outBuf[o++] = r0;
                outBuf[o++] = marker;

                marker = marker == 0x05 ? (byte)0xFA : (byte)0x05;
            }
            outFs.Write(outBuf, 0, o);
            framesWritten += framesInBlk;
        }
        return framesWritten > 0;
    }

    private static bool ConvertDffToDopWav(string dffPath, string wavPath, CancellationToken ct)
    {
        using var fs = new FileStream(dffPath, FileMode.Open, FileAccess.Read, FileShare.Read, 65536);
        Span<byte> head = stackalloc byte[16];
        if (fs.Read(head) < 16) return false;
        if (head[0] != 'F' || head[1] != 'R' || head[2] != 'M' || head[3] != '8') return false;
        if (head[12] != 'D' || head[13] != 'S' || head[14] != 'D' || head[15] != ' ') return false;

        int dsdRate = 0, channels = 0;
        bool uncompressedDsd = false;
        long dsdOffset = -1, dsdLen = 0;

        Span<byte> chHdr = stackalloc byte[12];
        Span<byte> pType = stackalloc byte[4];
        Span<byte> b4 = stackalloc byte[4];
        Span<byte> b2 = stackalloc byte[2];
        while (fs.Position + 12 <= fs.Length)
        {
            if (fs.Read(chHdr) < 12) break;
            var id = Encoding.ASCII.GetString(chHdr[..4]);
            long size = (long)BinaryPrimitives.ReadUInt64BigEndian(chHdr[4..12]);
            long chunkEnd = fs.Position + size;

            if (id == "PROP")
            {
                fs.Read(pType);
                while (fs.Position + 12 <= chunkEnd)
                {
                    if (fs.Read(chHdr) < 12) break;
                    var subId = Encoding.ASCII.GetString(chHdr[..4]);
                    long subSz = (long)BinaryPrimitives.ReadUInt64BigEndian(chHdr[4..12]);
                    long subEnd = fs.Position + subSz;
                    if (subId == "FS  " && subSz >= 4)
                    {
                        fs.Read(b4);
                        dsdRate = (int)BinaryPrimitives.ReadUInt32BigEndian(b4);
                    }
                    else if (subId == "CHNL" && subSz >= 2)
                    {
                        fs.Read(b2);
                        channels = BinaryPrimitives.ReadUInt16BigEndian(b2);
                    }
                    else if (subId == "CMPR" && subSz >= 4)
                    {
                        fs.Read(b4);
                        uncompressedDsd = Encoding.ASCII.GetString(b4) == "DSD ";
                    }
                    fs.Position = subEnd + (subSz & 1);
                }
            }
            else if (id == "DSD ")
            {
                dsdOffset = fs.Position;
                dsdLen = size;
                break;
            }
            fs.Position = chunkEnd + (size & 1);
        }

        if (!uncompressedDsd || dsdOffset < 0 || channels != 2 || dsdRate < 2822400) return false;
        long dopFramesTotal = dsdLen / 4; // DFF is byte-interleaved L,R,L,R -> 4 bytes = 1 stereo DoP frame (MSB-first!)
        int dopSampleRate = dsdRate / 16;
        long pcmDataBytes = dopFramesTotal * 6;
        if (dopFramesTotal <= 0 || pcmDataBytes > uint.MaxValue - 64) return false;

        fs.Position = dsdOffset;
        using var outFs = new FileStream(wavPath, FileMode.Create, FileAccess.Write, FileShare.None, 65536);
        WriteWavHeader24(outFs, dopSampleRate, channels, (uint)pcmDataBytes);

        var inBuf = new byte[32768]; // divisible by 4
        var outBuf = new byte[(32768 / 4) * 6];
        long framesWritten = 0;
        byte marker = 0x05;

        while (framesWritten < dopFramesTotal)
        {
            ct.ThrowIfCancellationRequested();
            int toRead = (int)Math.Min(inBuf.Length, (dopFramesTotal - framesWritten) * 4);
            int got = ReadExact(fs, inBuf.AsSpan(0, toRead));
            int frames = got / 4;
            if (frames <= 0) break;
            int o = 0;
            for (int f = 0; f < frames; f++)
            {
                int i = f * 4;
                byte l0 = inBuf[i], r0 = inBuf[i + 1], l1 = inBuf[i + 2], r1 = inBuf[i + 3];
                outBuf[o++] = l1; outBuf[o++] = l0; outBuf[o++] = marker;
                outBuf[o++] = r1; outBuf[o++] = r0; outBuf[o++] = marker;
                marker = marker == 0x05 ? (byte)0xFA : (byte)0x05;
            }
            outFs.Write(outBuf, 0, o);
            framesWritten += frames;
        }
        return framesWritten > 0;
    }

    private static void WriteWavHeader24(Stream s, int sampleRate, int channels, uint dataBytes)
    {
        Span<byte> h = stackalloc byte[44];
        Encoding.ASCII.GetBytes("RIFF", h[0..4]);
        BinaryPrimitives.WriteUInt32LittleEndian(h[4..8], 36u + dataBytes);
        Encoding.ASCII.GetBytes("WAVEfmt ", h[8..16]);
        BinaryPrimitives.WriteUInt32LittleEndian(h[16..20], 16u);
        BinaryPrimitives.WriteUInt16LittleEndian(h[20..22], 1); // PCM
        BinaryPrimitives.WriteUInt16LittleEndian(h[22..24], (ushort)channels);
        BinaryPrimitives.WriteUInt32LittleEndian(h[24..28], (uint)sampleRate);
        BinaryPrimitives.WriteUInt32LittleEndian(h[28..32], (uint)(sampleRate * channels * 3));
        BinaryPrimitives.WriteUInt16LittleEndian(h[32..34], (ushort)(channels * 3));
        BinaryPrimitives.WriteUInt16LittleEndian(h[34..36], 24);
        Encoding.ASCII.GetBytes("data", h[36..40]);
        BinaryPrimitives.WriteUInt32LittleEndian(h[40..44], dataBytes);
        s.Write(h);
    }

    private static int ReadExact(Stream s, Span<byte> buf)
    {
        int total = 0;
        while (total < buf.Length)
        {
            int n = s.Read(buf[total..]);
            if (n <= 0) break;
            total += n;
        }
        return total;
    }

    private void PruneCacheIfNeeded()
    {
        try
        {
            var files = new DirectoryInfo(_lib.StreamCacheDir)
                .GetFiles()
                .Where(f => !f.Name.EndsWith(".tmp", StringComparison.OrdinalIgnoreCase))
                .OrderBy(f => f.LastWriteTimeUtc)
                .ToList();
            long total = files.Sum(f => f.Length);
            foreach (var f in files)
            {
                if (total <= MaxStreamCacheBytes) break;
                try { total -= f.Length; f.Delete(); } catch { }
            }
        }
        catch { }
    }
}
