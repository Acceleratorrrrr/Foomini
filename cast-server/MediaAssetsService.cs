using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace FoominiCast;

/// <summary>
/// Serves album covers (embedded FLAC/ID3v2/MP4/DSF + folder cover), desktop saved lyrics (ESLyric + local),
/// and desktop 480-pt RMS waveform cache (.foomini-audio-cache).
/// </summary>
public sealed class MediaAssetsService
{
    private readonly LibraryService _lib;
    private readonly ConcurrentDictionary<string, (byte[] data, string mime)?> _trackCoverCache = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, (byte[] data, string mime)?> _dirCoverCache = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, string?> _embeddedLyricsCache = new(StringComparer.OrdinalIgnoreCase);
    private static readonly string[] CoverNames = { "cover", "folder", "front", "album", "booklet", "jacket", "artwork", "cd" };
    private static readonly string[] CoverSubDirs = { "bk", "booklet", "cover", "covers", "scans", "scan", "artwork", "img", "png" };
    private static readonly string[] CoverExts = { ".jpg", ".jpeg", ".png", ".webp" };
    private static readonly string[] LyricTagKeys = { "LYRICS", "SYNCEDLYRICS", "SYNCED LYRICS", "UNSYNCEDLYRICS", "UNSYNCED LYRICS" };

    // Idle background waveform prewarm state (single-worker, low CPU impact on Wyse 5070)
    private readonly object _prewarmLock = new();
    private CancellationTokenSource? _prewarmCts;
    private bool _prewarmRunning;
    private int _prewarmTotal;
    private int _prewarmCached;
    private int _prewarmComputed;
    private int _prewarmFailed;
    private int _prewarmSkipped;
    private string _prewarmCurrent = "";

    public MediaAssetsService(LibraryService lib)
    {
        _lib = lib;
    }

    public (byte[] data, string mime)? GetCover(TrackItem track)
    {
        var cacheKey = track.IsCue ? $"cue:{track.FsPath}" : $"tr:{track.Id}";
        if (_trackCoverCache.TryGetValue(cacheKey, out var hit)) return hit;
        if (_trackCoverCache.Count > 240) _trackCoverCache.Clear();

        (byte[] data, string mime)? found = null;
        var audioFile = track.IsCue ? (track.CueImagePath ?? track.FsPath) : track.FsPath;

        // 1. Try embedded artwork (FLAC / MP3 / WAV id3 / DSF id3 / MP4 covr / APEv2)
        if (!string.IsNullOrEmpty(audioFile) && File.Exists(audioFile))
        {
            found = TryExtractEmbeddedArt(audioFile);
        }

        // 2. Fallback to folder cover image (same dir, BK/Scans/Cover subdirs, or parent dir for Disc 1/2!)
        if (found == null)
        {
            var dir = Path.GetDirectoryName(audioFile);
            if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir))
            {
                found = _dirCoverCache.GetOrAdd(dir, TryFindFolderCoverDeep);
                if (_dirCoverCache.Count > 240) _dirCoverCache.Clear();
            }
        }

        _trackCoverCache[cacheKey] = found;
        return found;
    }

    private static (byte[] data, string mime)? TryFindFolderCoverDeep(string dir)
    {
        var direct = TryFindFolderCover(dir);
        if (direct != null) return direct;

        try
        {
            foreach (var sub in Directory.GetDirectories(dir))
            {
                var name = Path.GetFileName(sub).ToLowerInvariant();
                if (CoverSubDirs.Any(k => name == k || name.Contains(k)))
                {
                    var subHit = TryFindFolderCover(sub);
                    if (subHit != null) return subHit;
                }
            }
            // Multi-disc parent folder check (e.g. "...\Disc 1\01.flac" -> "...\cover.jpg")
            var leaf = Path.GetFileName(dir).ToLowerInvariant();
            if (Regex.IsMatch(leaf, @"^(disc|cd|disk)\s*\d+$") || leaf == "cue" || leaf == "源文件")
            {
                var parent = Path.GetDirectoryName(dir);
                if (!string.IsNullOrEmpty(parent) && Directory.Exists(parent))
                {
                    var pHit = TryFindFolderCover(parent);
                    if (pHit != null) return pHit;
                }
            }
        }
        catch { }
        return null;
    }

    private static (byte[] data, string mime)? TryFindFolderCover(string dir)
    {
        try
        {
            var imgs = Directory.GetFiles(dir)
                .Where(f => CoverExts.Contains(Path.GetExtension(f).ToLowerInvariant()))
                .ToList();
            if (imgs.Count == 0) return null;

            string? best = null;
            foreach (var name in CoverNames)
            {
                best = imgs.FirstOrDefault(f => Path.GetFileNameWithoutExtension(f).Contains(name, StringComparison.OrdinalIgnoreCase));
                if (best != null) break;
            }
            best ??= imgs.OrderBy(f => new FileInfo(f).Length).LastOrDefault(f => new FileInfo(f).Length < 12 * 1024 * 1024) ?? imgs[0];
            var bytes = File.ReadAllBytes(best);
            if (bytes.Length < 100) return null;
            var mime = Path.GetExtension(best).ToLowerInvariant() switch
            {
                ".png" => "image/png",
                ".webp" => "image/webp",
                _ => "image/jpeg",
            };
            return (bytes, mime);
        }
        catch { return null; }
    }

    private static (byte[] data, string mime)? TryExtractEmbeddedArt(string filePath)
    {
        try
        {
            var ext = Path.GetExtension(filePath).ToLowerInvariant();
            using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (ext == ".flac") return ExtractFlacPicture(fs);
            if (ext == ".mp3") return ExtractId3v2Picture(fs, 0);
            if (ext is ".wav" or ".wave") return ExtractWavId3Picture(fs);
            if (ext is ".ape" or ".tak" or ".wv") return ExtractApev2Picture(fs);
            if (ext == ".dsf")
            {
                Span<byte> h = stackalloc byte[28];
                if (fs.Read(h) == 28 && h[0] == 'D' && h[1] == 'S' && h[2] == 'D' && h[3] == ' ')
                {
                    long metaOff = (long)BinaryPrimitives.ReadUInt64LittleEndian(h[20..28]);
                    if (metaOff > 28 && metaOff < fs.Length)
                        return ExtractId3v2Picture(fs, metaOff);
                }
            }
            if (ext is ".m4a" or ".mp4") return ExtractMp4Covr(fs);
        }
        catch { }
        return null;
    }

    private static (byte[] data, string mime)? ExtractWavId3Picture(FileStream fs)
    {
        Span<byte> riff = stackalloc byte[12];
        if (fs.Read(riff) < 12) return null;
        if (Encoding.ASCII.GetString(riff[..4]) != "RIFF" || Encoding.ASCII.GetString(riff[8..12]) != "WAVE") return null;
        Span<byte> ch = stackalloc byte[8];
        while (fs.Position + 8 <= fs.Length)
        {
            if (fs.Read(ch) < 8) break;
            var id = Encoding.ASCII.GetString(ch[..4]);
            long sz = BinaryPrimitives.ReadUInt32LittleEndian(ch[4..8]);
            long next = fs.Position + sz + (sz & 1);
            if (id.Equals("id3 ", StringComparison.OrdinalIgnoreCase) && sz > 32)
            {
                return ExtractId3v2Picture(fs, fs.Position);
            }
            if (next <= fs.Position || next > fs.Length) break;
            fs.Position = next;
        }
        return null;
    }

    private static (byte[] data, string mime)? ExtractApev2Picture(FileStream fs)
    {
        if (fs.Length < 64) return null;
        fs.Position = fs.Length - 32;
        Span<byte> footer = stackalloc byte[32];
        if (fs.Read(footer) < 32) return null;
        if (Encoding.ASCII.GetString(footer[..8]) != "APETAGEX") return null;
        uint tagSize = BinaryPrimitives.ReadUInt32LittleEndian(footer[12..16]);
        uint itemCount = BinaryPrimitives.ReadUInt32LittleEndian(footer[16..20]);
        if (tagSize < 32 || tagSize > 16_000_000 || itemCount == 0 || itemCount > 256) return null;
        long start = fs.Length - tagSize;
        if (start < 0) return null;
        fs.Position = start;
        var buf = new byte[tagSize - 32];
        int read = fs.Read(buf, 0, buf.Length);
        int pos = 0;
        for (int i = 0; i < itemCount && pos + 10 < read; i++)
        {
            uint valLen = BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan(pos, 4));
            pos += 8; // len + flags
            int kStart = pos;
            while (pos < read && buf[pos] != 0) pos++;
            var key = Encoding.UTF8.GetString(buf, kStart, pos - kStart);
            pos++; // null
            if (pos + valLen > read) break;
            if (key.Contains("Cover Art", StringComparison.OrdinalIgnoreCase) && valLen > 64)
            {
                // APEv2 Cover Art payload: filename\0<raw image bytes>
                int z = Array.IndexOf(buf, (byte)0, pos, (int)Math.Min(valLen, 256));
                if (z >= pos && z + 1 < pos + valLen)
                {
                    int imgStart = z + 1;
                    int imgLen = (int)(pos + valLen - imgStart);
                    if (imgLen > 64)
                    {
                        var img = new byte[imgLen];
                        Buffer.BlockCopy(buf, imgStart, img, 0, imgLen);
                        return (img, DetectImageMime(img));
                    }
                }
            }
            pos += (int)valLen;
        }
        return null;
    }

    private static (byte[] data, string mime)? ExtractFlacPicture(FileStream fs)
    {
        Span<byte> sig = stackalloc byte[4];
        if (fs.Read(sig) < 4 || Encoding.ASCII.GetString(sig) != "fLaC") return null;
        Span<byte> blk = stackalloc byte[4];
        while (fs.Read(blk) == 4)
        {
            bool isLast = (blk[0] & 0x80) != 0;
            int type = blk[0] & 0x7F;
            int len = (blk[1] << 16) | (blk[2] << 8) | blk[3];
            if (type == 6 && len > 32 && len < 15_000_000)
            {
                var buf = new byte[len];
                if (fs.Read(buf, 0, len) == len)
                {
                    int p = 4; // skip pic type
                    int mimeLen = (int)BinaryPrimitives.ReadUInt32BigEndian(buf.AsSpan(p, 4)); p += 4;
                    if (mimeLen < 0 || p + mimeLen + 4 > len) return null;
                    var mime = Encoding.ASCII.GetString(buf, p, mimeLen); p += mimeLen;
                    int descLen = (int)BinaryPrimitives.ReadUInt32BigEndian(buf.AsSpan(p, 4)); p += 4 + descLen + 16;
                    if (p + 4 > len) return null;
                    int dataLen = (int)BinaryPrimitives.ReadUInt32BigEndian(buf.AsSpan(p, 4)); p += 4;
                    if (dataLen > 64 && p + dataLen <= len)
                    {
                        var img = new byte[dataLen];
                        Buffer.BlockCopy(buf, p, img, 0, dataLen);
                        return (img, string.IsNullOrEmpty(mime) ? DetectImageMime(img) : mime);
                    }
                }
            }
            else
            {
                fs.Seek(len, SeekOrigin.Current);
            }
            if (isLast) break;
        }
        return null;
    }

    private static (byte[] data, string mime)? ExtractId3v2Picture(FileStream fs, long offset)
    {
        fs.Position = offset;
        Span<byte> h = stackalloc byte[10];
        if (fs.Read(h) < 10 || h[0] != 'I' || h[1] != 'D' || h[2] != '3') return null;
        int ver = h[3];
        int tagSize = ((h[6] & 0x7F) << 21) | ((h[7] & 0x7F) << 14) | ((h[8] & 0x7F) << 7) | (h[9] & 0x7F);
        if (tagSize <= 0 || tagSize > 16_000_000) return null;
        var data = new byte[Math.Min(tagSize, (int)(fs.Length - fs.Position))];
        int read = fs.Read(data, 0, data.Length);
        int pos = 0;
        while (pos + 10 < read)
        {
            if (data[pos] == 0) break;
            var id = Encoding.ASCII.GetString(data, pos, 4);
            int fsz = ver >= 4
                ? ((data[pos + 4] & 0x7F) << 21) | ((data[pos + 5] & 0x7F) << 14) | ((data[pos + 6] & 0x7F) << 7) | (data[pos + 7] & 0x7F)
                : (int)BinaryPrimitives.ReadUInt32BigEndian(data.AsSpan(pos + 4, 4));
            pos += 10;
            if (fsz <= 0 || pos + fsz > read) break;
            if (id == "APIC" && fsz > 16)
            {
                int p = pos;
                byte textEnc = data[p++];
                int mStart = p;
                while (p < pos + fsz && data[p] != 0) p++;
                var mime = Encoding.ASCII.GetString(data, mStart, p - mStart);
                p++; // null
                if (p < pos + fsz) p++; // pic type
                if (textEnc is 1 or 2)
                {
                    while (p + 1 < pos + fsz && !(data[p] == 0 && data[p + 1] == 0)) p += 2;
                    p += 2;
                }
                else
                {
                    while (p < pos + fsz && data[p] != 0) p++;
                    p++;
                }
                int imgLen = pos + fsz - p;
                if (imgLen > 64)
                {
                    var img = new byte[imgLen];
                    Buffer.BlockCopy(data, p, img, 0, imgLen);
                    return (img, string.IsNullOrWhiteSpace(mime) || mime == "image/" ? DetectImageMime(img) : mime);
                }
            }
            pos += fsz;
        }
        return null;
    }

    private static (byte[] data, string mime)? ExtractMp4Covr(FileStream fs)
    {
        // Fast scan of first 2MB for 'covr' -> 'data' atom
        int maxScan = (int)Math.Min(fs.Length, 2_000_000);
        var buf = new byte[maxScan];
        int got = fs.Read(buf, 0, maxScan);
        for (int i = 4; i + 24 < got; i++)
        {
            if (buf[i] == 'c' && buf[i + 1] == 'o' && buf[i + 2] == 'v' && buf[i + 3] == 'r')
            {
                int dataPos = i + 8;
                if (dataPos + 16 < got && buf[dataPos] == 'd' && buf[dataPos + 1] == 'a' && buf[dataPos + 2] == 't' && buf[dataPos + 3] == 'a')
                {
                    int atomSize = (int)BinaryPrimitives.ReadUInt32BigEndian(buf.AsSpan(dataPos - 4, 4));
                    int imgStart = dataPos + 12;
                    int imgLen = atomSize - 16;
                    if (imgLen > 64 && imgStart + imgLen <= got)
                    {
                        var img = new byte[imgLen];
                        Buffer.BlockCopy(buf, imgStart, img, 0, imgLen);
                        return (img, DetectImageMime(img));
                    }
                }
            }
        }
        return null;
    }

    private static string DetectImageMime(byte[] bytes)
    {
        if (bytes.Length >= 8 && bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47)
            return "image/png";
        if (bytes.Length >= 12 && Encoding.ASCII.GetString(bytes, 0, 4) == "RIFF" && Encoding.ASCII.GetString(bytes, 8, 4) == "WEBP")
            return "image/webp";
        return "image/jpeg";
    }

    public object GetLyrics(TrackItem track)
    {
        var meta = _lib.GetTrackLyricMeta(track);
        object? manualChorusDto = meta.ManualChorus != null
            ? new { sig = meta.ManualChorus.Sig, overrides = meta.ManualChorus.Overrides, updatedAt = meta.ManualChorus.UpdatedAt }
            : null;

        if (meta.Instrumental)
        {
            return new
            {
                found = false,
                instrumental = true,
                preferExternal = meta.PreferExternal,
                offsetSec = meta.OffsetSec,
                hasOffset = meta.HasOffset,
                manualChorus = manualChorusDto,
                format = "",
                source = "instrumental",
                text = "",
            };
        }

        // 1. Writable NAS overlay lyrics (written only if server write backdoor was explicitly opened)
        var overlay = TryReadOverlayLyrics(track);
        if (overlay != null)
        {
            return new
            {
                found = true,
                instrumental = false,
                preferExternal = true,
                offsetSec = meta.OffsetSec,
                hasOffset = meta.HasOffset,
                manualChorus = manualChorusDto,
                format = overlay.Value.format,
                source = "server-overlay",
                text = overlay.Value.text,
            };
        }

        // 2. Desktop-matched priority:
        //    - Normal: Embedded tags -> Sidecar next to audio -> ESLyric cache directory
        //    - preferExternal=true (user replaced old embedded lyrics): Sidecar -> ESLyric cache -> Embedded tags
        (string format, string source, string text)? hit = null;
        if (meta.PreferExternal)
        {
            hit = TryReadSidecarLyrics(track)
                ?? TryReadIndexedEslyric(track)
                ?? TryReadEmbeddedLyrics(track);
        }
        else
        {
            hit = TryReadEmbeddedLyrics(track)
                ?? TryReadSidecarLyrics(track)
                ?? TryReadIndexedEslyric(track);
        }

        if (hit != null)
        {
            return new
            {
                found = true,
                instrumental = false,
                preferExternal = meta.PreferExternal,
                offsetSec = meta.OffsetSec,
                hasOffset = meta.HasOffset,
                manualChorus = manualChorusDto,
                format = hit.Value.format,
                source = hit.Value.source,
                text = hit.Value.text,
            };
        }

        return new
        {
            found = false,
            instrumental = false,
            preferExternal = meta.PreferExternal,
            offsetSec = meta.OffsetSec,
            hasOffset = meta.HasOffset,
            manualChorus = manualChorusDto,
            format = "",
            source = "",
            text = "",
        };
    }

    public bool SaveOverlayLyrics(TrackItem track, string text, string? format)
    {
        if (string.IsNullOrWhiteSpace(text)) return false;
        var ext = (format ?? "lrc").Trim().TrimStart('.').ToLowerInvariant();
        if (ext is not ("ttml" or "yrc" or "krc" or "lrc")) ext = "lrc";
        Directory.CreateDirectory(_lib.WritableLyricsDir);

        foreach (var oldExt in new[] { ".ttml", ".yrc", ".krc", ".lrc" })
        {
            var oldPath = Path.Combine(_lib.WritableLyricsDir, track.Id + oldExt);
            try { if (File.Exists(oldPath)) File.Delete(oldPath); } catch { }
        }

        var target = Path.Combine(_lib.WritableLyricsDir, $"{track.Id}.{ext}");
        var tmp = target + ".tmp";
        File.WriteAllText(tmp, text, new UTF8Encoding(false));
        File.Move(tmp, target, overwrite: true);
        _lib.RefreshIndexedLyricFiles();
        return true;
    }

    private (string format, string source, string text)? TryReadOverlayLyrics(TrackItem track)
    {
        if (string.IsNullOrEmpty(_lib.WritableLyricsDir) || !Directory.Exists(_lib.WritableLyricsDir)) return null;
        foreach (var ext in new[] { ".ttml", ".yrc", ".krc", ".lrc" })
        {
            var p = Path.Combine(_lib.WritableLyricsDir, track.Id + ext);
            if (File.Exists(p))
            {
                var txt = ReadTextSmart(p);
                if (!string.IsNullOrWhiteSpace(txt)) return (ext.TrimStart('.'), "server-overlay", txt);
            }
        }
        return null;
    }

    private (string format, string source, string text)? TryReadSidecarLyrics(TrackItem track)
    {
        var exts = new[] { ".ttml", ".yrc", ".krc", ".lrc" };
        var dir = Path.GetDirectoryName(track.FsPath);
        if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir)) return null;

        var candidates = new List<string>();
        if (!track.HasTrackSlice) candidates.Add(Path.GetFileNameWithoutExtension(track.FsPath));
        if (!string.IsNullOrWhiteSpace(track.Title))
        {
            if (!string.IsNullOrWhiteSpace(track.Artist) && track.Artist != "未知艺术家")
            {
                candidates.Add(SanitizeFile($"{track.Artist} - {track.Title}"));
                candidates.Add(SanitizeFile($"{track.Title} - {track.Artist}"));
            }
            candidates.Add(SanitizeFile(track.Title));
        }

        foreach (var c in candidates.Where(x => !string.IsNullOrWhiteSpace(x)).Distinct(StringComparer.OrdinalIgnoreCase))
        {
            foreach (var ext in exts)
            {
                var p = Path.Combine(dir, c + ext);
                if (File.Exists(p))
                {
                    var txt = ReadTextSmart(p);
                    if (!string.IsNullOrWhiteSpace(txt))
                        return (ext.TrimStart('.'), "local", txt);
                }
            }
        }
        return null;
    }

    private (string format, string source, string text)? TryReadIndexedEslyric(TrackItem track)
    {
        if (string.IsNullOrWhiteSpace(track.Title)) return null;
        var normTitle = LibraryService.NormLyricToken(track.Title);
        if (string.IsNullOrEmpty(normTitle)) return null;
        var normArtist = (track.Artist == "未知艺术家") ? "" : LibraryService.NormLyricToken(track.Artist);
        var normExactAT = !string.IsNullOrEmpty(normArtist) ? normArtist + normTitle : "";
        var normExactTA = !string.IsNullOrEmpty(normArtist) ? normTitle + normArtist : "";

        IndexedLyricFile? bestFile = null;
        int bestScore = 0;

        foreach (var f in _lib.GetIndexedLyricFiles())
        {
            if (f.IsOverlay) continue; // Overlay files are keyed by track.Id and already checked
            var normBase = f.NormBase;
            if (string.IsNullOrEmpty(normBase)) continue;

            int score = 0;
            if (!string.IsNullOrEmpty(normExactAT) && (normBase == normExactAT || normBase == normExactTA))
            {
                score = 150;
            }
            else if (normBase == normTitle)
            {
                score = 110;
            }
            else if (normBase.Contains(normTitle, StringComparison.Ordinal))
            {
                // Guard against short-title false matches (e.g. "AIR", "One" inside unrelated filenames!)
                bool hasArtist = !string.IsNullOrEmpty(normArtist) && normBase.Contains(normArtist, StringComparison.Ordinal);
                double ratio = (double)normTitle.Length / Math.Max(1, normBase.Length);
                if (normTitle.Length <= 4 && !hasArtist && ratio < 0.6) continue;
                if (!hasArtist && ratio < 0.38) continue;
                score = hasArtist ? 105 : 65;
            }
            else
            {
                continue;
            }

            if (f.Ext == ".ttml") score += 20;
            else if (f.Ext is ".yrc" or ".krc") score += 12;
            else if (f.Ext == ".lrc") score += 5;

            if (score > bestScore)
            {
                bestScore = score;
                bestFile = f;
            }
        }

        if (bestFile != null && File.Exists(bestFile.FullPath))
        {
            var txt = ReadTextSmart(bestFile.FullPath);
            if (!string.IsNullOrWhiteSpace(txt))
                return (bestFile.Ext.TrimStart('.'), "eslyric", txt);
        }
        return null;
    }

    private (string format, string source, string text)? TryReadEmbeddedLyrics(TrackItem track)
    {
        if (track.HasTrackSlice) return null; // Whole-CD CUE images don't hold per-track embedded lyrics
        var filePath = track.FsPath;
        if (string.IsNullOrEmpty(filePath) || !File.Exists(filePath)) return null;

        if (_embeddedLyricsCache.Count > 300) _embeddedLyricsCache.Clear();
        var raw = _embeddedLyricsCache.GetOrAdd(filePath, ExtractEmbeddedLyricsText);
        if (string.IsNullOrWhiteSpace(raw)) return null;

        var trimmed = raw.Trim();
        var fmt = trimmed.StartsWith("<tt", StringComparison.OrdinalIgnoreCase) || trimmed.Contains("<tt ", StringComparison.OrdinalIgnoreCase)
            ? "ttml"
            : "lrc";
        return (fmt, "embedded", trimmed);
    }

    private static string? ExtractEmbeddedLyricsText(string filePath)
    {
        try
        {
            var ext = Path.GetExtension(filePath).ToLowerInvariant();
            using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (ext == ".flac") return ExtractFlacVorbisLyrics(fs);
            if (ext == ".mp3") return ExtractId3v2Lyrics(fs, 0);
            if (ext is ".wav" or ".wave") return ExtractWavId3Lyrics(fs);
            if (ext is ".ape" or ".tak" or ".wv") return ExtractApev2Lyrics(fs);
            if (ext == ".dsf")
            {
                Span<byte> h = stackalloc byte[28];
                if (fs.Read(h) == 28 && h[0] == 'D' && h[1] == 'S' && h[2] == 'D' && h[3] == ' ')
                {
                    long metaOff = (long)BinaryPrimitives.ReadUInt64LittleEndian(h[20..28]);
                    if (metaOff > 28 && metaOff < fs.Length)
                        return ExtractId3v2Lyrics(fs, metaOff);
                }
            }
            if (ext is ".m4a" or ".mp4") return ExtractMp4Lyrics(fs);
        }
        catch { }
        return null;
    }

    private static string? ExtractFlacVorbisLyrics(FileStream fs)
    {
        Span<byte> sig = stackalloc byte[4];
        if (fs.Read(sig) < 4 || Encoding.ASCII.GetString(sig) != "fLaC") return null;
        Span<byte> hdr = stackalloc byte[4];
        while (fs.Read(hdr) == 4)
        {
            bool isLast = (hdr[0] & 0x80) != 0;
            int type = hdr[0] & 0x7F;
            int len = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3];
            if (type == 4 && len > 8 && len < 4_000_000)
            {
                var buf = new byte[len];
                if (fs.Read(buf, 0, len) == len)
                {
                    int p = 0;
                    int vLen = (int)BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan(p, 4)); p += 4 + vLen;
                    if (p + 4 <= len)
                    {
                        int count = (int)BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan(p, 4)); p += 4;
                        string? best = null;
                        for (int i = 0; i < count && p + 4 <= len; i++)
                        {
                            int cLen = (int)BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan(p, 4)); p += 4;
                            if (cLen <= 0 || p + cLen > len) break;
                            var kv = Encoding.UTF8.GetString(buf, p, cLen); p += cLen;
                            var eq = kv.IndexOf('=');
                            if (eq <= 0) continue;
                            var k = kv[..eq].Trim();
                            if (LyricTagKeys.Any(lk => lk.Equals(k, StringComparison.OrdinalIgnoreCase)))
                            {
                                var val = kv[(eq + 1)..].Trim();
                                if (!string.IsNullOrWhiteSpace(val) && (best == null || val.Contains('[') && !best.Contains('[')))
                                    best = val;
                            }
                        }
                        if (!string.IsNullOrWhiteSpace(best)) return best;
                    }
                }
            }
            else
            {
                fs.Seek(len, SeekOrigin.Current);
            }
            if (isLast) break;
        }
        return null;
    }

    private static string? ExtractWavId3Lyrics(FileStream fs)
    {
        Span<byte> riff = stackalloc byte[12];
        if (fs.Read(riff) < 12) return null;
        if (Encoding.ASCII.GetString(riff[..4]) != "RIFF" || Encoding.ASCII.GetString(riff[8..12]) != "WAVE") return null;
        Span<byte> ch = stackalloc byte[8];
        while (fs.Position + 8 <= fs.Length)
        {
            if (fs.Read(ch) < 8) break;
            var id = Encoding.ASCII.GetString(ch[..4]);
            long sz = BinaryPrimitives.ReadUInt32LittleEndian(ch[4..8]);
            long next = fs.Position + sz + (sz & 1);
            if (id.Equals("id3 ", StringComparison.OrdinalIgnoreCase) && sz > 16)
                return ExtractId3v2Lyrics(fs, fs.Position);
            if (next <= fs.Position || next > fs.Length) break;
            fs.Position = next;
        }
        return null;
    }

    private static string? ExtractId3v2Lyrics(FileStream fs, long offset)
    {
        fs.Position = offset;
        Span<byte> h = stackalloc byte[10];
        if (fs.Read(h) < 10 || h[0] != 'I' || h[1] != 'D' || h[2] != '3') return null;
        int ver = h[3];
        int tagSize = ((h[6] & 0x7F) << 21) | ((h[7] & 0x7F) << 14) | ((h[8] & 0x7F) << 7) | (h[9] & 0x7F);
        if (tagSize <= 0 || tagSize > 16_000_000) return null;
        var data = new byte[Math.Min(tagSize, (int)(fs.Length - fs.Position))];
        int read = fs.Read(data, 0, data.Length);
        int pos = 0;
        string? best = null;
        while (pos + 10 < read && data[pos] != 0)
        {
            var id = Encoding.ASCII.GetString(data, pos, 4);
            int fsz = ver >= 4
                ? ((data[pos + 4] & 0x7F) << 21) | ((data[pos + 5] & 0x7F) << 14) | ((data[pos + 6] & 0x7F) << 7) | (data[pos + 7] & 0x7F)
                : (int)BinaryPrimitives.ReadUInt32BigEndian(data.AsSpan(pos + 4, 4));
            pos += 10;
            if (fsz <= 0 || pos + fsz > read) break;

            if (id == "USLT" && fsz > 5)
            {
                byte enc = data[pos];
                int p = pos + 4; // skip enc + 3-byte lang
                SkipId3NullTerm(data, ref p, pos + fsz, enc);
                var txt = DecodeId3Payload(data, p, pos + fsz - p, enc);
                if (!string.IsNullOrWhiteSpace(txt) && (best == null || txt.Contains('[') && !best.Contains('[')))
                    best = txt;
            }
            else if (id == "TXXX" && fsz > 3)
            {
                byte enc = data[pos];
                int p = pos + 1;
                int descStart = p;
                SkipId3NullTerm(data, ref p, pos + fsz, enc);
                int descEnd = enc is 1 or 2 ? Math.Max(descStart, p - 2) : Math.Max(descStart, p - 1);
                var desc = DecodeId3Payload(data, descStart, descEnd - descStart, enc).Trim();
                if (LyricTagKeys.Any(lk => lk.Equals(desc, StringComparison.OrdinalIgnoreCase)))
                {
                    var txt = DecodeId3Payload(data, p, pos + fsz - p, enc);
                    if (!string.IsNullOrWhiteSpace(txt) && (best == null || txt.Contains('[') && !best.Contains('[')))
                        best = txt;
                }
            }
            pos += fsz;
        }
        return best;
    }

    private static void SkipId3NullTerm(byte[] data, ref int p, int end, byte enc)
    {
        if (enc is 1 or 2)
        {
            while (p + 1 < end && !(data[p] == 0 && data[p + 1] == 0)) p += 2;
            p = Math.Min(end, p + 2);
        }
        else
        {
            while (p < end && data[p] != 0) p++;
            p = Math.Min(end, p + 1);
        }
    }

    private static string DecodeId3Payload(byte[] data, int start, int len, byte enc)
    {
        if (len <= 0 || start < 0 || start + len > data.Length) return "";
        string s = enc switch
        {
            1 => (len >= 2 && data[start] == 0xFE && data[start + 1] == 0xFF)
                ? Encoding.BigEndianUnicode.GetString(data, start + 2, len - 2)
                : (len >= 2 && data[start] == 0xFF && data[start + 1] == 0xFE)
                    ? Encoding.Unicode.GetString(data, start + 2, len - 2)
                    : Encoding.Unicode.GetString(data, start, len),
            2 => Encoding.BigEndianUnicode.GetString(data, start, len),
            3 => Encoding.UTF8.GetString(data, start, len),
            _ => Encoding.Latin1.GetString(data, start, len),
        };
        return s.TrimEnd('\0').Trim();
    }

    private static string? ExtractApev2Lyrics(FileStream fs)
    {
        if (fs.Length < 64) return null;
        fs.Position = fs.Length - 32;
        Span<byte> footer = stackalloc byte[32];
        if (fs.Read(footer) < 32 || Encoding.ASCII.GetString(footer[..8]) != "APETAGEX") return null;
        uint tagSize = BinaryPrimitives.ReadUInt32LittleEndian(footer[12..16]);
        uint itemCount = BinaryPrimitives.ReadUInt32LittleEndian(footer[16..20]);
        if (tagSize < 32 || tagSize > 16_000_000 || itemCount == 0 || itemCount > 512) return null;
        long start = fs.Length - tagSize;
        if (start < 0) return null;
        fs.Position = start;
        var buf = new byte[tagSize - 32];
        int read = fs.Read(buf, 0, buf.Length);
        int pos = 0;
        for (int i = 0; i < itemCount && pos + 10 < read; i++)
        {
            uint valLen = BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan(pos, 4));
            pos += 8;
            int kStart = pos;
            while (pos < read && buf[pos] != 0) pos++;
            var key = Encoding.UTF8.GetString(buf, kStart, pos - kStart);
            pos++;
            if (pos + valLen > read) break;
            if (LyricTagKeys.Any(lk => lk.Equals(key, StringComparison.OrdinalIgnoreCase)) && valLen > 2)
            {
                var txt = Encoding.UTF8.GetString(buf, pos, (int)valLen).TrimEnd('\0').Trim();
                if (!string.IsNullOrWhiteSpace(txt)) return txt;
            }
            pos += (int)valLen;
        }
        return null;
    }

    private static string? ExtractMp4Lyrics(FileStream fs)
    {
        int maxScan = (int)Math.Min(fs.Length, 2_000_000);
        var buf = new byte[maxScan];
        int got = fs.Read(buf, 0, maxScan);
        for (int i = 4; i + 24 < got; i++)
        {
            // '©lyr' = 0xA9, 'l', 'y', 'r'
            if (buf[i] == 0xA9 && buf[i + 1] == 'l' && buf[i + 2] == 'y' && buf[i + 3] == 'r')
            {
                int dataPos = i + 8;
                if (dataPos + 16 < got && buf[dataPos] == 'd' && buf[dataPos + 1] == 'a' && buf[dataPos + 2] == 't' && buf[dataPos + 3] == 'a')
                {
                    int atomSize = (int)BinaryPrimitives.ReadUInt32BigEndian(buf.AsSpan(dataPos - 4, 4));
                    int txtStart = dataPos + 12;
                    int txtLen = atomSize - 16;
                    if (txtLen > 2 && txtStart + txtLen <= got)
                    {
                        var txt = Encoding.UTF8.GetString(buf, txtStart, txtLen).Trim();
                        if (!string.IsNullOrWhiteSpace(txt)) return txt;
                    }
                }
            }
        }
        return null;
    }

    public async Task<object> GetWaveformAsync(TrackItem track, CancellationToken ct, bool includeSpec = false)
    {
        try
        {
            var jsonPath = _lib.ResolveAudioCacheFile(track);
            if (!string.IsNullOrEmpty(jsonPath) && File.Exists(jsonPath))
            {
                var parsed = ParseWaveformCacheFile(jsonPath, includeSpec);
                if (parsed != null) return parsed;
            }

            // On-demand 480-pt RMS waveform extraction on NAS (cached to WritableAudioCacheDir so it only computes ONCE!)
            if (_lib.FfmpegReady && track.Duration <= 900)
            {
                var computed = await ComputeAndCacheWaveformViaFfmpegAsync(track, ct, includeSpec);
                if (computed != null) return computed;
            }
        }
        catch { }
        return new { found = false };
    }

    private static object? ParseWaveformCacheFile(string jsonPath, bool includeSpec)
    {
        var rawText = File.ReadAllText(jsonPath, Encoding.UTF8).TrimStart('\uFEFF');
        using var doc = JsonDocument.Parse(rawText);
        var root = doc.RootElement;
        if (!root.TryGetProperty("rms", out var rmsEl) || rmsEl.ValueKind != JsonValueKind.String) return null;
        var b64 = rmsEl.GetString();
        if (string.IsNullOrEmpty(b64)) return null;
        var bytes = Convert.FromBase64String(b64);
        var arr = new double[bytes.Length];
        for (int i = 0; i < bytes.Length; i++) arr[i] = Math.Round(bytes[i] / 255.0, 3);
        double dyn = root.TryGetProperty("dynRange", out var dEl) && dEl.ValueKind == JsonValueKind.Number ? dEl.GetDouble() : 0;
        var src = root.TryGetProperty("decodeSource", out var sEl) && sEl.ValueKind == JsonValueKind.String ? (sEl.GetString() ?? "cache") : "cache";

        if (!includeSpec)
            return new { found = true, rms = arr, dynRange = dyn, source = src };

        JsonElement? specClone = root.TryGetProperty("spec", out var spEl) && spEl.ValueKind == JsonValueKind.Object ? spEl.Clone() : null;
        JsonElement? chorusClone = root.TryGetProperty("chorusDecision", out var chEl) && chEl.ValueKind == JsonValueKind.Object ? chEl.Clone() : null;
        return new
        {
            found = true,
            rms = arr,
            rmsB64 = b64,
            dynRange = dyn,
            source = src,
            spec = specClone,
            chorusDecision = chorusClone,
        };
    }

    public object GetPrewarmStatus()
    {
        lock (_prewarmLock)
        {
            return new
            {
                running = _prewarmRunning,
                total = _prewarmTotal,
                cached = _prewarmCached,
                computed = _prewarmComputed,
                failed = _prewarmFailed,
                skipped = _prewarmSkipped,
                currentTrack = _prewarmCurrent,
            };
        }
    }

    public object StartWaveformPrewarm(bool stop = false)
    {
        lock (_prewarmLock)
        {
            if (stop)
            {
                _prewarmCts?.Cancel();
                _prewarmRunning = false;
                return GetPrewarmStatus();
            }
            if (_prewarmRunning) return GetPrewarmStatus();

            var tracks = _lib.GetAllTracksSnapshot();
            _prewarmCts?.Dispose();
            _prewarmCts = new CancellationTokenSource();
            var ct = _prewarmCts.Token;

            _prewarmRunning = true;
            _prewarmTotal = tracks.Count;
            _prewarmCached = 0;
            _prewarmComputed = 0;
            _prewarmFailed = 0;
            _prewarmSkipped = 0;
            _prewarmCurrent = "";

            _ = Task.Run(async () =>
            {
                try
                {
                    foreach (var tr in tracks)
                    {
                        if (ct.IsCancellationRequested) break;
                        if (_lib.ResolveAudioCacheFile(tr) != null)
                        {
                            lock (_prewarmLock) _prewarmCached++;
                            continue;
                        }
                        if (!_lib.FfmpegReady || tr.Duration > 900)
                        {
                            lock (_prewarmLock) _prewarmSkipped++;
                            continue;
                        }
                        lock (_prewarmLock) _prewarmCurrent = tr.Title;
                        try
                        {
                            var res = await ComputeAndCacheWaveformViaFfmpegAsync(tr, ct, includeSpec: false);
                            lock (_prewarmLock)
                            {
                                if (res != null) _prewarmComputed++;
                                else _prewarmFailed++;
                            }
                        }
                        catch (OperationCanceledException) { break; }
                        catch
                        {
                            lock (_prewarmLock) _prewarmFailed++;
                        }
                        // Yield slightly so Wyse 5070 stays cool and responsive for live audio streams
                        await Task.Delay(35, ct);
                    }
                }
                catch { }
                finally
                {
                    lock (_prewarmLock)
                    {
                        _prewarmRunning = false;
                        _prewarmCurrent = "";
                    }
                }
            }, ct);

            return GetPrewarmStatus();
        }
    }

    private async Task<object?> ComputeAndCacheWaveformViaFfmpegAsync(TrackItem track, CancellationToken ct, bool includeSpec = false)
    {
        var srcPath = track.HasTrackSlice ? (track.CueImagePath ?? track.FsPath) : track.FsPath;
        if (string.IsNullOrEmpty(srcPath) || !File.Exists(srcPath)) return null;

        var args = new List<string> { "-hide_banner", "-loglevel", "error" };
        if (track.HasTrackSlice && track.CueStartSec > 0.01)
        {
            args.Add("-ss");
            args.Add(track.CueStartSec.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture));
        }
        args.Add("-i");
        args.Add(srcPath);
        if (track.HasTrackSlice && track.CueEndSec.HasValue && track.CueEndSec.Value > track.CueStartSec + 0.5)
        {
            args.Add("-t");
            args.Add((track.CueEndSec.Value - track.CueStartSec).ToString("0.###", System.Globalization.CultureInfo.InvariantCulture));
        }
        args.AddRange(new[] { "-vn", "-ac", "1", "-ar", "8000", "-c:a", "pcm_f32le", "-f", "wav", "pipe:1" });

        var psi = new System.Diagnostics.ProcessStartInfo(_lib.FfmpegPath)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (var a in args) psi.ArgumentList.Add(a);

        using var proc = System.Diagnostics.Process.Start(psi);
        if (proc == null) return null;
        using var reg = ct.Register(() => { try { if (!proc.HasExited) proc.Kill(true); } catch { } });

        var rmsList = await Task.Run(() =>
        {
            var s = proc.StandardOutput.BaseStream;
            Span<byte> riff = stackalloc byte[12];
            if (ReadExact(s, riff) < 12) return null;
            Span<byte> ch = stackalloc byte[8];
            var skip = new byte[4096];
            bool found = false;
            while (ReadExact(s, ch) == 8)
            {
                if (ch[0] == 'd' && ch[1] == 'a' && ch[2] == 't' && ch[3] == 'a') { found = true; break; }
                uint sz = BinaryPrimitives.ReadUInt32LittleEndian(ch[4..8]);
                long rem = sz + (sz & 1);
                while (rem > 0)
                {
                    int n = s.Read(skip, 0, (int)Math.Min(skip.Length, rem));
                    if (n <= 0) return null;
                    rem -= n;
                }
            }
            if (!found) return null;

            const int blockSamples = 400; // 50ms @ 8kHz
            var blocks = new List<float>(4096);
            var buf = new byte[16384];
            int carry = 0;
            double sqSum = 0;
            int cnt = 0;
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                int got = s.Read(buf, carry, buf.Length - carry);
                if (got <= 0) break;
                int avail = carry + got;
                int nSamp = avail / 4;
                int consumed = nSamp * 4;
                for (int i = 0; i < consumed; i += 4)
                {
                    float v = BitConverter.ToSingle(buf, i);
                    sqSum += v * v;
                    cnt++;
                    if (cnt >= blockSamples)
                    {
                        blocks.Add((float)Math.Sqrt(sqSum / cnt));
                        sqSum = 0;
                        cnt = 0;
                    }
                }
                carry = avail - consumed;
                if (carry > 0) Buffer.BlockCopy(buf, consumed, buf, 0, carry);
            }
            if (cnt > 0) blocks.Add((float)Math.Sqrt(sqSum / cnt));
            return blocks;
        }, ct);

        await proc.WaitForExitAsync(ct);
        if (rmsList == null || rmsList.Count < 16) return null;

        var sorted = rmsList.OrderBy(x => x).ToArray();
        float scale = Math.Max(0.02f, sorted[(int)(sorted.Length * 0.98)]);
        const int targetPts = 480;
        var outArr = new double[targetPts];
        var quant = new byte[targetPts];
        for (int i = 0; i < targetPts; i++)
        {
            double pos = (i / (double)(targetPts - 1)) * (rmsList.Count - 1);
            int lo = (int)Math.Floor(pos);
            int hi = Math.Min(rmsList.Count - 1, lo + 1);
            double frac = pos - lo;
            double v = Math.Min(1.0, (rmsList[lo] * (1.0 - frac) + rmsList[hi] * frac) / scale);
            outArr[i] = Math.Round(v, 3);
            quant[i] = (byte)Math.Clamp((int)Math.Round(v * 255.0), 0, 255);
        }

        var qSorted = outArr.OrderBy(x => x).ToArray();
        double dyn = Math.Round(qSorted[(int)(targetPts * 0.90)] - qSorted[(int)(targetPts * 0.20)], 3);
        var b64 = Convert.ToBase64String(quant);

        try
        {
            var durHalf = (long)Math.Round(track.Duration * 2.0);
            var keyStr = $"{track.RawPath.Trim().Replace('/', '\\').ToLowerInvariant()}|sub:{track.Subsong}|d:{durHalf}";
            var payload = JsonSerializer.Serialize(new
            {
                v = 2,
                key = keyStr,
                duration = track.Duration,
                rmsMethod = "rms",
                rmsLen = targetPts,
                rms = b64,
                dynRange = dyn,
                decodeSource = "nas-ffmpeg",
                updatedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            });
            var outPath = Path.Combine(_lib.WritableAudioCacheDir, track.Id + ".json");
            File.WriteAllText(outPath, payload, new UTF8Encoding(false));
            _lib.RegisterAudioCacheFile(track, outPath);
        }
        catch { }

        if (includeSpec)
            return new { found = true, rms = outArr, rmsB64 = b64, dynRange = dyn, source = "nas-ffmpeg", spec = (object?)null, chorusDecision = (object?)null };
        return new { found = true, rms = outArr, dynRange = dyn, source = "nas-ffmpeg" };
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

    private static string ReadTextSmart(string path)
    {
        var bytes = File.ReadAllBytes(path);
        if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE) return Encoding.Unicode.GetString(bytes, 2, bytes.Length - 2);
        if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF) return Encoding.BigEndianUnicode.GetString(bytes, 2, bytes.Length - 2);
        if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF) return Encoding.UTF8.GetString(bytes, 3, bytes.Length - 3);
        try { return new UTF8Encoding(false, true).GetString(bytes); } catch { }
        try { return Encoding.GetEncoding("gb18030").GetString(bytes); } catch { }
        return Encoding.UTF8.GetString(bytes);
    }

    private static string SanitizeFile(string s)
    {
        foreach (var c in Path.GetInvalidFileNameChars()) s = s.Replace(c, '_');
        return s.Trim();
    }

    private static string NormSearch(string s) => Regex.Replace((s ?? "").ToLowerInvariant(), @"[\s\-_~～·•/\\()（）\[\]【】「」『』.,!?'""]+", "");
}
