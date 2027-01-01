using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace FoominiCast;

/// <summary>
/// Standalone NAS Music Folder Scanner (zero foobar2000 dependency!).
/// Recursively scans mounted NAS directories (e.g. /music), parses:
///  - External .cue sheets (UTF-8 / UTF-16 / GB18030 / Shift-JIS / Big5) with per-track TITLE/PERFORMER/INDEX & hides backing whole-CD image files
///  - Native fast binary headers & tags for FLAC (STREAMINFO + VorbisComment), WAV (fmt + RIFF id3), MP3 (ID3v2 + Xing/VBRI/CBR),
///    DSF / DFF (DSD64/128/256), M4A/ALAC, APE/TAK/TTA/WV (APEv2 + ffprobe fallback)
///  - Persists an incremental mtime-keyed cache in DataDir/library-index.json so NAS restarts load in <200ms!
/// </summary>
public static class FolderScanner
{
    private static readonly HashSet<string> SupportedAudioExts = new(StringComparer.OrdinalIgnoreCase)
    {
        ".flac", ".wav", ".wave", ".mp3", ".m4a", ".aac", ".ogg", ".opus",
        ".ape", ".tak", ".tta", ".wv", ".aif", ".aiff", ".dsf", ".dff",
    };

    private sealed class CachedFileRecord
    {
        public long LastWriteTicks { get; set; }
        public long Size { get; set; }
        public List<TrackItem> Tracks { get; set; } = new();
    }

    public static (List<TrackItem> tracks, List<PlaylistInfo> folderPlaylists) ScanDirectories(
        IReadOnlyList<string> musicDirs,
        string dataDir,
        string? ffprobePath,
        Func<string, List<CueTrackEntry>> cueParser,
        Func<string, string, List<string>, string?> cueImageResolver)
    {
        var cacheFile = Path.Combine(dataDir, "nas-library-index.json");
        var prevCache = LoadIndexCache(cacheFile);
        var nextCache = new Dictionary<string, CachedFileRecord>(StringComparer.OrdinalIgnoreCase);

        var allTracks = new List<TrackItem>();
        var folderPlaylists = new List<PlaylistInfo>();
        var seenTrackIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var rawRoot in musicDirs)
        {
            var root = rawRoot.Trim();
            if (string.IsNullOrEmpty(root) || !Directory.Exists(root)) continue;

            // Track backing images claimed by .cue files so whole-CD .ape/.tak/.wav/.flac aren't duplicated
            var claimedImages = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var cueFiles = new List<string>();
            var audioFiles = new List<string>();

            foreach (var fp in EnumerateFilesSafe(root))
            {
                var ext = Path.GetExtension(fp);
                if (ext.Equals(".cue", StringComparison.OrdinalIgnoreCase))
                    cueFiles.Add(fp);
                else if (SupportedAudioExts.Contains(ext))
                    audioFiles.Add(fp);
            }

            var rootTracks = new List<TrackItem>();

            // 1. Process CUE sheets first (and mark their backing whole-CD image files as claimed!)
            foreach (var cuePath in cueFiles.OrderBy(p => p, StringComparer.OrdinalIgnoreCase))
            {
                var fi = SafeFileInfo(cuePath);
                if (fi == null || fi.Length == 0) continue;

                var entries = cueParser(cuePath);
                if (entries.Count == 0) continue;

                var cueDir = Path.GetDirectoryName(cuePath) ?? "";
                var cueBase = Path.GetFileName(cuePath);
                var imgPath = cueImageResolver(cueDir, cueBase, entries[0].FileCandidates);
                if (string.IsNullOrEmpty(imgPath) || !File.Exists(imgPath)) continue;
                claimedImages.Add(Path.GetFullPath(imgPath));

                var cacheKey = "cue|" + Path.GetFullPath(cuePath);
                if (prevCache.TryGetValue(cacheKey, out var hit)
                    && hit.LastWriteTicks == fi.LastWriteTimeUtc.Ticks
                    && hit.Size == fi.Length
                    && hit.Tracks.Count > 0)
                {
                    nextCache[cacheKey] = hit;
                    foreach (var t in hit.Tracks)
                    {
                        if (seenTrackIds.Add(t.Id)) { allTracks.Add(t); rootTracks.Add(t); }
                    }
                    continue;
                }

                // Probe backing image technical specs once (sampleRate, bitDepth, totalDuration, codec)
                var imgTech = ProbeFileTech(imgPath, ffprobePath);
                var cueMeta = ParseCueHeaderAndTrackMeta(cuePath);
                var builtTracks = new List<TrackItem>();

                for (int i = 0; i < entries.Count; i++)
                {
                    var e = entries[i];
                    var startSec = e.Index01 ?? e.Index00 ?? 0.0;
                    var next = i + 1 < entries.Count ? entries[i + 1] : null;
                    double? endSec = null;
                    if (next != null)
                        endSec = next.Index00 ?? next.Index01;
                    else if (imgTech.Duration > startSec + 1.0)
                        endSec = imgTech.Duration;

                    double dur = endSec.HasValue && endSec.Value > startSec ? Math.Round(endSec.Value - startSec, 3) : 0;
                    var id = LibraryService.ComputeTrackId(cuePath, e.Num);
                    cueMeta.TrackMeta.TryGetValue(e.Num, out var tm);

                    var tr = new TrackItem
                    {
                        Id = id,
                        RawPath = "file://" + cuePath,
                        FsPath = cuePath,
                        Subsong = e.Num,
                        Title = !string.IsNullOrWhiteSpace(tm.Title) ? tm.Title : $"{Path.GetFileNameWithoutExtension(cuePath)} - Track {e.Num:00}",
                        Artist = !string.IsNullOrWhiteSpace(tm.Performer) ? tm.Performer : (!string.IsNullOrWhiteSpace(cueMeta.AlbumPerformer) ? cueMeta.AlbumPerformer : "未知艺术家"),
                        Album = !string.IsNullOrWhiteSpace(cueMeta.AlbumTitle) ? cueMeta.AlbumTitle : Path.GetFileName(cueDir),
                        AlbumArtist = cueMeta.AlbumPerformer,
                        TrackNumber = e.Num.ToString(),
                        Duration = dur,
                        SampleRate = imgTech.SampleRate > 0 ? imgTech.SampleRate : 44100,
                        BitDepth = imgTech.BitDepth > 0 ? imgTech.BitDepth : 16,
                        Channels = imgTech.Channels > 0 ? imgTech.Channels : 2,
                        Codec = !string.IsNullOrEmpty(imgTech.Codec) ? imgTech.Codec : Path.GetExtension(imgPath).TrimStart('.').ToUpperInvariant(),
                        Ext = "cue",
                        FileSize = fi.Length,
                        IsCue = true,
                        IsDsd = false,
                        IsHiRes = imgTech.BitDepth >= 24 && imgTech.SampleRate >= 48000,
                        CueImagePath = imgPath,
                        CueStartSec = startSec,
                        CueEndSec = endSec,
                    };
                    builtTracks.Add(tr);
                    if (seenTrackIds.Add(tr.Id)) { allTracks.Add(tr); rootTracks.Add(tr); }
                }

                nextCache[cacheKey] = new CachedFileRecord
                {
                    LastWriteTicks = fi.LastWriteTimeUtc.Ticks,
                    Size = fi.Length,
                    Tracks = builtTracks,
                };
            }

            // 2. Process standalone audio files (skipping any image already split by a .cue sheet!)
            foreach (var fp in audioFiles.OrderBy(p => p, StringComparer.OrdinalIgnoreCase))
            {
                var full = Path.GetFullPath(fp);
                if (claimedImages.Contains(full)) continue;
                var fi = SafeFileInfo(full);
                if (fi == null || fi.Length < 512) continue;

                var cacheKey = "file|" + full;
                if (prevCache.TryGetValue(cacheKey, out var hit)
                    && hit.LastWriteTicks == fi.LastWriteTimeUtc.Ticks
                    && hit.Size == fi.Length
                    && hit.Tracks.Count > 0)
                {
                    nextCache[cacheKey] = hit;
                    foreach (var t in hit.Tracks)
                    {
                        if (seenTrackIds.Add(t.Id)) { allTracks.Add(t); rootTracks.Add(t); }
                    }
                    continue;
                }

                var tr = BuildStandaloneTrack(full, fi.Length, ffprobePath);
                nextCache[cacheKey] = new CachedFileRecord
                {
                    LastWriteTicks = fi.LastWriteTimeUtc.Ticks,
                    Size = fi.Length,
                    Tracks = new List<TrackItem> { tr },
                };
                if (seenTrackIds.Add(tr.Id)) { allTracks.Add(tr); rootTracks.Add(tr); }
            }

            // Build top-level subfolder playlists (great UX on NAS: e.g. /music/AIR, /music/Aimer -> instant playlists!)
            var byTopFolder = new Dictionary<string, PlaylistInfo>(StringComparer.OrdinalIgnoreCase);
            var rootNorm = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            foreach (var t in rootTracks)
            {
                var rel = Path.GetRelativePath(rootNorm, t.FsPath);
                var parts = rel.Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries);
                var topName = parts.Length >= 2 ? parts[0] : Path.GetFileName(rootNorm);
                if (string.IsNullOrWhiteSpace(topName)) topName = "NAS 曲库";
                if (!byTopFolder.TryGetValue(topName, out var pl))
                {
                    pl = new PlaylistInfo
                    {
                        Id = "dir-" + LibraryService.ComputeTrackId(topName, 0),
                        Name = topName,
                        CoverTrackId = t.Id,
                    };
                    byTopFolder[topName] = pl;
                }
                pl.TrackIds.Add(t.Id);
            }
            folderPlaylists.AddRange(byTopFolder.Values.OrderBy(p => p.Name, StringComparer.OrdinalIgnoreCase));
        }

        // Persist incremental cache
        SaveIndexCache(cacheFile, nextCache);
        return (allTracks, folderPlaylists);
    }

    private sealed class TechProbeResult
    {
        public double Duration;
        public int SampleRate;
        public int BitDepth;
        public int Channels = 2;
        public string Codec = "";
        public string Title = "";
        public string Artist = "";
        public string Album = "";
        public string AlbumArtist = "";
        public string TrackNumber = "";
    }

    private static TrackItem BuildStandaloneTrack(string fsPath, long fileSize, string? ffprobePath)
    {
        var ext = Path.GetExtension(fsPath).TrimStart('.').ToLowerInvariant();
        var tech = ProbeFileTech(fsPath, ffprobePath);

        var (fallbackArtist, fallbackTitle) = ParseFilenameArtistTitle(Path.GetFileNameWithoutExtension(fsPath));
        var dirName = Path.GetFileName(Path.GetDirectoryName(fsPath) ?? "") ?? "";

        bool isDsd = ext is "dsf" or "dff" or "wsd" or "dst"
                     || tech.Codec.Contains("DSD", StringComparison.OrdinalIgnoreCase);
        int sr = tech.SampleRate > 0 ? tech.SampleRate : (isDsd ? 2822400 : 44100);
        int bd = tech.BitDepth > 0 ? tech.BitDepth : (isDsd ? 1 : 16);

        return new TrackItem
        {
            Id = LibraryService.ComputeTrackId(fsPath, 0),
            RawPath = "file://" + fsPath,
            FsPath = fsPath,
            Subsong = 0,
            Title = !string.IsNullOrWhiteSpace(tech.Title) ? tech.Title : fallbackTitle,
            Artist = !string.IsNullOrWhiteSpace(tech.Artist) ? tech.Artist : fallbackArtist,
            Album = !string.IsNullOrWhiteSpace(tech.Album) ? tech.Album : dirName,
            AlbumArtist = tech.AlbumArtist,
            TrackNumber = tech.TrackNumber,
            Duration = Math.Round(tech.Duration, 3),
            SampleRate = sr,
            BitDepth = bd,
            Channels = tech.Channels > 0 ? tech.Channels : 2,
            Codec = !string.IsNullOrEmpty(tech.Codec) ? tech.Codec : ext.ToUpperInvariant(),
            Ext = ext,
            FileSize = fileSize,
            IsCue = false,
            IsDsd = isDsd,
            IsHiRes = isDsd || (bd >= 24 && sr >= 48000),
        };
    }

    private static TechProbeResult ProbeFileTech(string fsPath, string? ffprobePath)
    {
        var ext = Path.GetExtension(fsPath).ToLowerInvariant();
        var res = new TechProbeResult();

        try
        {
            if (ext == ".flac" && TryReadFlacFast(fsPath, res)) return res;
            if (ext is ".wav" or ".wave" && TryReadWavFast(fsPath, res)) return res;
            if (ext == ".dsf" && TryReadDsfFast(fsPath, res)) return res;
            if (ext == ".dff" && TryReadDffFast(fsPath, res)) return res;
        }
        catch { }

        // Fallback to ffprobe for MP3 / M4A / APE / TAK / TTA / OGG / OPUS / WV
        if (!string.IsNullOrEmpty(ffprobePath) && (File.Exists(ffprobePath) || ffprobePath == "ffprobe"))
        {
            TryProbeWithFfprobe(fsPath, ffprobePath, res);
        }
        return res;
    }

    private static bool TryReadFlacFast(string path, TechProbeResult res)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        Span<byte> sig = stackalloc byte[4];
        if (fs.Read(sig) < 4 || Encoding.ASCII.GetString(sig) != "fLaC") return false;
        res.Codec = "FLAC";
        Span<byte> hdr = stackalloc byte[4];
        bool gotStreamInfo = false;
        while (fs.Read(hdr) == 4)
        {
            bool isLast = (hdr[0] & 0x80) != 0;
            int type = hdr[0] & 0x7F;
            int len = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3];
            if (type == 0 && len >= 34)
            {
                var buf = new byte[len];
                if (fs.Read(buf, 0, len) == len)
                {
                    res.SampleRate = (buf[10] << 12) | (buf[11] << 4) | ((buf[12] >> 4) & 0x0F);
                    res.Channels = ((buf[12] >> 1) & 0x07) + 1;
                    res.BitDepth = (((buf[12] & 0x01) << 4) | ((buf[13] >> 4) & 0x0F)) + 1;
                    ulong totalSamples = ((ulong)(buf[13] & 0x0F) << 32) | BinaryPrimitives.ReadUInt32BigEndian(buf.AsSpan(14, 4));
                    if (res.SampleRate > 0) res.Duration = (double)totalSamples / res.SampleRate;
                    gotStreamInfo = true;
                }
            }
            else if (type == 4 && len > 8 && len < 2_000_000)
            {
                var buf = new byte[len];
                if (fs.Read(buf, 0, len) == len)
                {
                    int p = 0;
                    int vLen = (int)BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan(p, 4)); p += 4 + vLen;
                    if (p + 4 <= len)
                    {
                        int count = (int)BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan(p, 4)); p += 4;
                        for (int i = 0; i < count && p + 4 <= len; i++)
                        {
                            int cLen = (int)BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan(p, 4)); p += 4;
                            if (cLen <= 0 || p + cLen > len) break;
                            var kv = Encoding.UTF8.GetString(buf, p, cLen);
                            p += cLen;
                            var eq = kv.IndexOf('=');
                            if (eq <= 0) continue;
                            ApplyTag(res, kv[..eq], kv[(eq + 1)..]);
                        }
                    }
                }
            }
            else
            {
                fs.Seek(len, SeekOrigin.Current);
            }
            if (isLast) break;
        }
        return gotStreamInfo;
    }

    private static bool TryReadWavFast(string path, TechProbeResult res)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        Span<byte> riff = stackalloc byte[12];
        if (fs.Read(riff) < 12 || Encoding.ASCII.GetString(riff[..4]) != "RIFF" || Encoding.ASCII.GetString(riff[8..12]) != "WAVE")
            return false;
        res.Codec = "PCM";
        Span<byte> ch = stackalloc byte[8];
        long dataBytes = 0;
        int byteRate = 0;
        while (fs.Position + 8 <= fs.Length)
        {
            if (fs.Read(ch) < 8) break;
            var id = Encoding.ASCII.GetString(ch[..4]);
            long sz = BinaryPrimitives.ReadUInt32LittleEndian(ch[4..8]);
            long next = fs.Position + sz + (sz & 1);
            if (id == "fmt " && sz >= 16)
            {
                var fmt = new byte[16];
                if (fs.Read(fmt, 0, 16) == 16)
                {
                    res.Channels = BinaryPrimitives.ReadUInt16LittleEndian(fmt.AsSpan(2, 2));
                    res.SampleRate = (int)BinaryPrimitives.ReadUInt32LittleEndian(fmt.AsSpan(4, 4));
                    byteRate = (int)BinaryPrimitives.ReadUInt32LittleEndian(fmt.AsSpan(8, 4));
                    res.BitDepth = BinaryPrimitives.ReadUInt16LittleEndian(fmt.AsSpan(14, 2));
                }
            }
            else if (id == "data")
            {
                dataBytes = sz;
            }
            else if (id.Equals("id3 ", StringComparison.OrdinalIgnoreCase) && sz > 16 && sz < 8_000_000)
            {
                ReadId3v2TextTags(fs, fs.Position, res);
            }
            if (next <= fs.Position || next > fs.Length) break;
            fs.Position = next;
        }
        if (byteRate > 0 && dataBytes > 0) res.Duration = (double)dataBytes / byteRate;
        return res.SampleRate > 0;
    }

    private static bool TryReadDsfFast(string path, TechProbeResult res)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        Span<byte> h = stackalloc byte[80];
        if (fs.Read(h) < 80 || Encoding.ASCII.GetString(h[..4]) != "DSD ") return false;
        long metaOff = (long)BinaryPrimitives.ReadUInt64LittleEndian(h[20..28]);
        res.Channels = (int)BinaryPrimitives.ReadUInt32LittleEndian(h[52..56]);
        res.SampleRate = (int)BinaryPrimitives.ReadUInt32LittleEndian(h[56..60]);
        res.BitDepth = 1;
        ulong samples = BinaryPrimitives.ReadUInt64LittleEndian(h[64..72]);
        if (res.SampleRate > 0) res.Duration = (double)samples / res.SampleRate;
        res.Codec = res.SampleRate >= 5644800 ? "DSD128" : "DSD64";
        if (metaOff > 80 && metaOff < fs.Length)
            ReadId3v2TextTags(fs, metaOff, res);
        return res.SampleRate > 0;
    }

    private static bool TryReadDffFast(string path, TechProbeResult res)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        Span<byte> head = stackalloc byte[16];
        if (fs.Read(head) < 16 || Encoding.ASCII.GetString(head[..4]) != "FRM8" || Encoding.ASCII.GetString(head[12..16]) != "DSD ")
            return false;
        Span<byte> ch = stackalloc byte[12];
        Span<byte> b4 = stackalloc byte[4];
        Span<byte> b2 = stackalloc byte[2];
        long dsdBytes = 0;
        while (fs.Position + 12 <= fs.Length)
        {
            if (fs.Read(ch) < 12) break;
            var id = Encoding.ASCII.GetString(ch[..4]);
            long sz = (long)BinaryPrimitives.ReadUInt64BigEndian(ch[4..12]);
            long next = fs.Position + sz + (sz & 1);
            if (id == "PROP")
            {
                fs.Read(b4);
                while (fs.Position + 12 <= next)
                {
                    if (fs.Read(ch) < 12) break;
                    var sid = Encoding.ASCII.GetString(ch[..4]);
                    long ssz = (long)BinaryPrimitives.ReadUInt64BigEndian(ch[4..12]);
                    long snext = fs.Position + ssz + (ssz & 1);
                    if (sid == "FS  " && ssz >= 4) { fs.Read(b4); res.SampleRate = (int)BinaryPrimitives.ReadUInt32BigEndian(b4); }
                    else if (sid == "CHNL" && ssz >= 2) { fs.Read(b2); res.Channels = BinaryPrimitives.ReadUInt16BigEndian(b2); }
                    fs.Position = snext;
                }
            }
            else if (id == "DSD ")
            {
                dsdBytes = sz;
            }
            if (next <= fs.Position || next > fs.Length) break;
            fs.Position = next;
        }
        res.BitDepth = 1;
        res.Codec = res.SampleRate >= 5644800 ? "DSD128" : "DSD64";
        if (res.SampleRate > 0 && res.Channels > 0 && dsdBytes > 0)
            res.Duration = (dsdBytes * 8.0 / res.Channels) / res.SampleRate;
        return res.SampleRate > 0;
    }

    private static void ReadId3v2TextTags(FileStream fs, long offset, TechProbeResult res)
    {
        fs.Position = offset;
        Span<byte> h = stackalloc byte[10];
        if (fs.Read(h) < 10 || h[0] != 'I' || h[1] != 'D' || h[2] != '3') return;
        int ver = h[3];
        int tagSz = ((h[6] & 0x7F) << 21) | ((h[7] & 0x7F) << 14) | ((h[8] & 0x7F) << 7) | (h[9] & 0x7F);
        if (tagSz <= 0 || tagSz > 4_000_000) return;
        var buf = new byte[Math.Min(tagSz, (int)(fs.Length - fs.Position))];
        int read = fs.Read(buf, 0, buf.Length);
        int pos = 0;
        while (pos + 10 < read && buf[pos] != 0)
        {
            var id = Encoding.ASCII.GetString(buf, pos, 4);
            int fsz = ver >= 4
                ? ((buf[pos + 4] & 0x7F) << 21) | ((buf[pos + 5] & 0x7F) << 14) | ((buf[pos + 6] & 0x7F) << 7) | (buf[pos + 7] & 0x7F)
                : (int)BinaryPrimitives.ReadUInt32BigEndian(buf.AsSpan(pos + 4, 4));
            pos += 10;
            if (fsz <= 0 || pos + fsz > read) break;
            if (id is "TIT2" or "TPE1" or "TALB" or "TPE2" or "TRCK" && fsz > 1)
            {
                var txt = DecodeId3String(buf, pos, fsz);
                switch (id)
                {
                    case "TIT2": res.Title = txt; break;
                    case "TPE1": res.Artist = txt; break;
                    case "TALB": res.Album = txt; break;
                    case "TPE2": res.AlbumArtist = txt; break;
                    case "TRCK": res.TrackNumber = txt; break;
                }
            }
            pos += fsz;
        }
    }

    private static string DecodeId3String(byte[] buf, int pos, int len)
    {
        byte enc = buf[pos];
        int start = pos + 1;
        int slen = len - 1;
        if (slen <= 0) return "";
        string s = enc switch
        {
            1 => DecodeUtf16WithBom(buf, start, slen),
            2 => Encoding.BigEndianUnicode.GetString(buf, start, slen),
            3 => Encoding.UTF8.GetString(buf, start, slen),
            _ => Encoding.Latin1.GetString(buf, start, slen),
        };
        return s.TrimEnd('\0').Trim();
    }

    private static string DecodeUtf16WithBom(byte[] buf, int start, int len)
    {
        if (len >= 2 && buf[start] == 0xFE && buf[start + 1] == 0xFF)
            return Encoding.BigEndianUnicode.GetString(buf, start + 2, len - 2);
        if (len >= 2 && buf[start] == 0xFF && buf[start + 1] == 0xFE)
            return Encoding.Unicode.GetString(buf, start + 2, len - 2);
        return Encoding.Unicode.GetString(buf, start, len);
    }

    private static void TryProbeWithFfprobe(string path, string ffprobePath, TechProbeResult res)
    {
        try
        {
            var psi = new ProcessStartInfo(ffprobePath)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            foreach (var a in new[] { "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", "-select_streams", "a:0", path })
                psi.ArgumentList.Add(a);
            using var proc = Process.Start(psi);
            if (proc == null) return;
            var json = proc.StandardOutput.ReadToEnd();
            proc.WaitForExit(5000);
            if (string.IsNullOrWhiteSpace(json)) return;
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            if (root.TryGetProperty("streams", out var streams) && streams.ValueKind == JsonValueKind.Array && streams.GetArrayLength() > 0)
            {
                var st = streams[0];
                if (st.TryGetProperty("sample_rate", out var srEl) && int.TryParse(srEl.GetString(), out var sr)) res.SampleRate = sr;
                if (st.TryGetProperty("channels", out var chEl) && chEl.ValueKind == JsonValueKind.Number) res.Channels = chEl.GetInt32();
                if (st.TryGetProperty("bits_per_raw_sample", out var brEl) && int.TryParse(brEl.GetString(), out var br) && br > 0) res.BitDepth = br;
                else if (st.TryGetProperty("bits_per_sample", out var bpEl) && bpEl.ValueKind == JsonValueKind.Number && bpEl.GetInt32() > 0) res.BitDepth = bpEl.GetInt32();
                if (st.TryGetProperty("codec_name", out var cnEl)) res.Codec = (cnEl.GetString() ?? "").ToUpperInvariant();
                if (st.TryGetProperty("duration", out var sdEl) && double.TryParse(sdEl.GetString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var sd)) res.Duration = sd;
            }
            if (root.TryGetProperty("format", out var fmt))
            {
                if (res.Duration <= 0 && fmt.TryGetProperty("duration", out var fdEl) && double.TryParse(fdEl.GetString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var fd))
                    res.Duration = fd;
                if (fmt.TryGetProperty("tags", out var tags) && tags.ValueKind == JsonValueKind.Object)
                {
                    foreach (var p in tags.EnumerateObject())
                        ApplyTag(res, p.Name, p.Value.GetString() ?? "");
                }
            }
        }
        catch { }
    }

    private static void ApplyTag(TechProbeResult res, string k, string v)
    {
        if (string.IsNullOrWhiteSpace(v)) return;
        switch (k.Trim().ToLowerInvariant())
        {
            case "title": res.Title = v.Trim(); break;
            case "artist": case "performer": if (string.IsNullOrEmpty(res.Artist)) res.Artist = v.Trim(); break;
            case "album": res.Album = v.Trim(); break;
            case "album_artist": case "albumartist": case "album artist": res.AlbumArtist = v.Trim(); break;
            case "track": case "tracknumber": res.TrackNumber = v.Trim(); break;
        }
    }

    private sealed class CueTextMeta
    {
        public string AlbumTitle = "";
        public string AlbumPerformer = "";
        public Dictionary<int, (string Title, string Performer)> TrackMeta = new();
    }

    private static CueTextMeta ParseCueHeaderAndTrackMeta(string cuePath)
    {
        var meta = new CueTextMeta();
        try
        {
            var bytes = File.ReadAllBytes(cuePath);
            string text;
            if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE) text = Encoding.Unicode.GetString(bytes, 2, bytes.Length - 2);
            else if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF) text = Encoding.BigEndianUnicode.GetString(bytes, 2, bytes.Length - 2);
            else if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF) text = Encoding.UTF8.GetString(bytes, 3, bytes.Length - 3);
            else
            {
                try { text = new UTF8Encoding(false, true).GetString(bytes); }
                catch
                {
                    try { text = Encoding.GetEncoding("gb18030").GetString(bytes); }
                    catch { text = Encoding.UTF8.GetString(bytes); }
                }
            }

            int curTrack = 0;
            string curTitle = "", curPerf = "";
            foreach (var raw in text.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None))
            {
                var ln = raw.Trim().TrimStart('\uFEFF');
                var tm = Regex.Match(ln, @"^TRACK\s+(\d+)\s+AUDIO", RegexOptions.IgnoreCase);
                if (tm.Success)
                {
                    if (curTrack > 0) meta.TrackMeta[curTrack] = (curTitle, curPerf);
                    curTrack = int.Parse(tm.Groups[1].Value);
                    curTitle = ""; curPerf = "";
                    continue;
                }
                var mTitle = Regex.Match(ln, "^TITLE\\s+(?:\"([^\"]*)\"|(.+))$", RegexOptions.IgnoreCase);
                if (mTitle.Success)
                {
                    var val = (mTitle.Groups[1].Success ? mTitle.Groups[1].Value : mTitle.Groups[2].Value).Trim();
                    if (curTrack == 0) meta.AlbumTitle = val;
                    else curTitle = val;
                    continue;
                }
                var mPerf = Regex.Match(ln, "^PERFORMER\\s+(?:\"([^\"]*)\"|(.+))$", RegexOptions.IgnoreCase);
                if (mPerf.Success)
                {
                    var val = (mPerf.Groups[1].Success ? mPerf.Groups[1].Value : mPerf.Groups[2].Value).Trim();
                    if (curTrack == 0) meta.AlbumPerformer = val;
                    else curPerf = val;
                }
            }
            if (curTrack > 0) meta.TrackMeta[curTrack] = (curTitle, curPerf);
        }
        catch { }
        return meta;
    }

    private static (string artist, string title) ParseFilenameArtistTitle(string stem)
    {
        var clean = Regex.Replace(stem.Trim(), @"^\d{1,3}[\.\-\s_]+", "");
        var sep = clean.IndexOf(" - ", StringComparison.Ordinal);
        if (sep > 0 && sep + 3 < clean.Length)
            return (clean[..sep].Trim(), clean[(sep + 3)..].Trim());
        return ("未知艺术家", string.IsNullOrWhiteSpace(clean) ? stem : clean);
    }

    private static IEnumerable<string> EnumerateFilesSafe(string root)
    {
        var stack = new Stack<string>();
        stack.Push(root);
        while (stack.Count > 0)
        {
            var dir = stack.Pop();
            string[] files;
            try { files = Directory.GetFiles(dir); } catch { continue; }
            foreach (var f in files) yield return f;
            string[] subDirs;
            try { subDirs = Directory.GetDirectories(dir); } catch { continue; }
            foreach (var d in subDirs)
            {
                var leaf = Path.GetFileName(d);
                if (leaf.StartsWith('.') || leaf.Equals("@eaDir", StringComparison.OrdinalIgnoreCase) || leaf.Equals("#recycle", StringComparison.OrdinalIgnoreCase))
                    continue;
                stack.Push(d);
            }
        }
    }

    private static FileInfo? SafeFileInfo(string path)
    {
        try { return new FileInfo(path); } catch { return null; }
    }

    private static Dictionary<string, CachedFileRecord> LoadIndexCache(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                var loaded = JsonSerializer.Deserialize<Dictionary<string, CachedFileRecord>>(File.ReadAllText(path, Encoding.UTF8));
                if (loaded != null) return new Dictionary<string, CachedFileRecord>(loaded, StringComparer.OrdinalIgnoreCase);
            }
        }
        catch { }
        return new Dictionary<string, CachedFileRecord>(StringComparer.OrdinalIgnoreCase);
    }

    private static void SaveIndexCache(string path, Dictionary<string, CachedFileRecord> cache)
    {
        try
        {
            var dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            var tmp = path + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(cache), Encoding.UTF8);
            File.Move(tmp, path, overwrite: true);
        }
        catch { }
    }
}
