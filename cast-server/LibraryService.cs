using System.Collections.Concurrent;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace FoominiCast;

public sealed class ServerOptions
{
    public string FoocolorRoot { get; set; } = "";
    public string ProfileDir { get; set; } = "";
    public List<string> MusicDirs { get; set; } = new();
    public string DataDir { get; set; } = "";
    public List<string> LyricsDirs { get; set; } = new();
    public List<(string FromPrefix, string ToPrefix)> PathMaps { get; set; } = new();
    public string? OverrideLanIp { get; set; }
    public int Port { get; set; } = 18499;
    public string ServerName { get; set; } = "";
    // Read-only by default: remote writes are rejected (403 READ_ONLY_MODE) unless explicitly unlocked on server!
    public bool AllowRemoteWrite { get; set; } = false;
    public string WriteKey { get; set; } = "";
    public string AccessToken { get; set; } = "";
}

public sealed class ManualChorusRecord
{
    public string Sig { get; set; } = "";
    public Dictionary<string, int> Overrides { get; set; } = new();
    public long UpdatedAt { get; set; }
}

public sealed class TrackLyricMeta
{
    public bool Instrumental { get; set; }
    public bool PreferExternal { get; set; }
    public double OffsetSec { get; set; }
    public bool HasOffset { get; set; }
    public ManualChorusRecord? ManualChorus { get; set; }
}

public sealed class IndexedLyricFile
{
    public string FullPath { get; set; } = "";
    public string Ext { get; set; } = "";
    public string BaseName { get; set; } = "";
    public string NormBase { get; set; } = "";
    public bool IsOverlay { get; set; }
}

public sealed class TrackItem
{
    public string Id { get; set; } = "";
    public string RawPath { get; set; } = "";
    public string FsPath { get; set; } = "";
    public string DesktopSourcePath { get; set; } = "";
    public int Subsong { get; set; }
    public string Title { get; set; } = "";
    public string Artist { get; set; } = "";
    public string Album { get; set; } = "";
    public string AlbumArtist { get; set; } = "";
    public string TrackNumber { get; set; } = "";
    public string DiscNumber { get; set; } = "";
    public string Date { get; set; } = "";
    public double Duration { get; set; }
    public int SampleRate { get; set; }
    public int BitDepth { get; set; }
    public int Channels { get; set; } = 2;
    public int Bitrate { get; set; }
    public string Codec { get; set; } = "";
    public long FileSize { get; set; }
    public bool IsCue { get; set; }
    public bool IsEmbeddedCue { get; set; }
    public bool HasTrackSlice => IsCue || IsEmbeddedCue;
    public bool IsDsd { get; set; }
    public bool IsHiRes { get; set; }
    public string Ext { get; set; } = "";

    public string? CueImagePath { get; set; }
    public double CueStartSec { get; set; }
    public double? CueEndSec { get; set; }
}

public sealed class PlaylistInfo
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public List<string> TrackIds { get; set; } = new();
    public string CoverTrackId { get; set; } = "";
}

public sealed class AlbumSummary
{
    public string Name { get; set; } = "";
    public string Artist { get; set; } = "";
    public int TrackCount { get; set; }
    public string CoverTrackId { get; set; } = "";
    public bool IsHiRes { get; set; }
    public bool IsDsd { get; set; }
    public List<string> TrackIds { get; set; } = new();
}

public sealed class CueTrackEntry
{
    public int Num { get; set; }
    public string File { get; set; } = "";
    public List<string> FileCandidates { get; set; } = new();
    public double? Index00 { get; set; }
    public double? Index01 { get; set; }
}

public sealed class LibraryService
{
    private static readonly Regex VideoExtRx = new(@"\.(mp4|mkv|webm|mov|avi|m4v|ts|m2ts|flv|wmv|mpg|mpeg)$", RegexOptions.IgnoreCase | RegexOptions.Compiled);
    private static readonly Regex AudioImageExtRx = new(@"\.(tak|ape|wav|wave|flac|wv|tta|m4a|alac|aif|aiff|mp3|ogg|opus|dsf|dff|mka)$", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    public ServerOptions Options { get; }
    public string FoocolorRoot { get; }
    public string ProfileDir { get; }
    public string DataDir { get; }
    public string FfmpegPath { get; }
    public string FfprobePath { get; }
    public string FlacPath { get; }
    public string OpusEncPath { get; }
    public List<string> LyricsDirs { get; }
    public string WritableLyricsDir { get; }
    public List<string> AudioCacheDirs { get; }
    public string WritableAudioCacheDir { get; }
    public string StreamCacheDir { get; }
    public string RunMode { get; private set; } = "foocolor"; // foocolor | standalone-nas | hybrid-nas

    private readonly object _lock = new();
    private Dictionary<string, TrackItem> _tracksById = new(StringComparer.OrdinalIgnoreCase);
    private List<TrackItem> _allTracks = new();
    private List<PlaylistInfo> _playlists = new();
    private List<AlbumSummary> _albums = new();
    private HashSet<string> _favorites = new(StringComparer.OrdinalIgnoreCase);
    private HashSet<string> _castAddedFavs = new(StringComparer.OrdinalIgnoreCase);
    private HashSet<string> _castRemovedFavs = new(StringComparer.OrdinalIgnoreCase);
    private Dictionary<string, string> _audioCacheByExactKey = new(StringComparer.OrdinalIgnoreCase);
    private Dictionary<string, string> _audioCacheByLeafKey = new(StringComparer.OrdinalIgnoreCase);
    private HashSet<string> _instrumentalKeys = new(StringComparer.OrdinalIgnoreCase);
    private HashSet<string> _preferExternalKeys = new(StringComparer.OrdinalIgnoreCase);
    private Dictionary<string, double> _lyricOffsetByKey = new(StringComparer.OrdinalIgnoreCase);
    private Dictionary<string, ManualChorusRecord> _manualChorusByKey = new(StringComparer.OrdinalIgnoreCase);
    private LyricsMetaOverlay _lyricsMetaOverlay = new();
    private List<IndexedLyricFile> _indexedLyricFiles = new();
    private Dictionary<string, string?> _nasLeafFallback = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, List<CueTrackEntry>> _cueCache = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, List<CueTrackEntry>> _embeddedCueCache = new(StringComparer.OrdinalIgnoreCase);
    private DateTime _tempWriteUnlockUntilUtc = DateTime.MinValue;

    public DateTime LastLoadedUtc { get; private set; }
    public int TrackCount => _allTracks.Count;
    public int PlaylistCount => _playlists.Count;
    public int AlbumCount => _albums.Count;
    public int FavoriteCount { get { lock (_lock) return _allTracks.Count(IsFavorite); } }
    public int CachedWaveformCount { get { lock (_lock) return _audioCacheByExactKey.Values.Distinct(StringComparer.OrdinalIgnoreCase).Count(); } }
    public int IndexedLyricCount { get { lock (_lock) return _indexedLyricFiles.Count; } }
    public bool FfmpegReady => !string.IsNullOrEmpty(FfmpegPath) && (File.Exists(FfmpegPath) || FfmpegPath == "ffmpeg");
    public bool OpusReady => (!string.IsNullOrEmpty(OpusEncPath) && (File.Exists(OpusEncPath) || OpusEncPath == "opusenc"))
        || (!RuntimeInformation.IsOSPlatform(OSPlatform.Windows) && FfmpegReady);
    public bool IsTempWriteBackdoorActive { get { lock (_lock) return DateTime.UtcNow < _tempWriteUnlockUntilUtc; } }
    public DateTime? TempWriteBackdoorExpiresUtc { get { lock (_lock) return DateTime.UtcNow < _tempWriteUnlockUntilUtc ? _tempWriteUnlockUntilUtc : null; } }

    public string GetWriteBackdoorMode()
    {
        if (Options.AllowRemoteWrite) return "open";
        if (IsTempWriteBackdoorActive) return "temp";
        if (!string.IsNullOrWhiteSpace(Options.WriteKey)) return "key";
        return "disabled";
    }

    public void SetTempWriteBackdoor(bool enable, int minutes)
    {
        lock (_lock)
        {
            _tempWriteUnlockUntilUtc = enable
                ? DateTime.UtcNow.AddMinutes(Math.Clamp(minutes <= 0 ? 30 : minutes, 1, 720))
                : DateTime.MinValue;
        }
    }

    public bool IsWriteAllowed(bool isLoopback, string? providedWriteKey)
    {
        if (isLoopback) return true;
        if (Options.AllowRemoteWrite) return true;
        if (IsTempWriteBackdoorActive) return true;
        if (!string.IsNullOrWhiteSpace(Options.WriteKey)
            && !string.IsNullOrWhiteSpace(providedWriteKey)
            && CryptographicEquals(Options.WriteKey, providedWriteKey.Trim()))
            return true;
        return false;
    }

    public bool IsAccessTokenValid(bool isLoopback, string? providedToken)
    {
        if (string.IsNullOrWhiteSpace(Options.AccessToken)) return true;
        if (isLoopback) return true;
        if (string.IsNullOrWhiteSpace(providedToken)) return false;
        return CryptographicEquals(Options.AccessToken, providedToken.Trim());
    }

    private static bool CryptographicEquals(string expected, string actual)
    {
        var a = Encoding.UTF8.GetBytes(expected);
        var b = Encoding.UTF8.GetBytes(actual);
        return System.Security.Cryptography.CryptographicOperations.FixedTimeEquals(a, b);
    }

    static LibraryService()
    {
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
    }

    public LibraryService(ServerOptions opts)
    {
        Options = opts;
        FoocolorRoot = (opts.FoocolorRoot ?? "").TrimEnd('\\', '/');
        ProfileDir = !string.IsNullOrWhiteSpace(opts.ProfileDir)
            ? opts.ProfileDir.TrimEnd('\\', '/')
            : (!string.IsNullOrEmpty(FoocolorRoot) ? Path.Combine(FoocolorRoot, "profile") : "");

        DataDir = !string.IsNullOrWhiteSpace(opts.DataDir)
            ? opts.DataDir.TrimEnd('\\', '/')
            : (!string.IsNullOrEmpty(ProfileDir) && Directory.Exists(ProfileDir)
                ? ProfileDir
                : Path.Combine(AppContext.BaseDirectory, "data"));
        Directory.CreateDirectory(DataDir);

        var exeParent = Path.GetDirectoryName(AppContext.BaseDirectory.TrimEnd('\\', '/')) ?? "";
        var profileParent = !string.IsNullOrEmpty(ProfileDir) ? (Path.GetDirectoryName(ProfileDir) ?? "") : "";

        FfmpegPath = ResolveBinary("FOOMINI_FFMPEG",
            !string.IsNullOrEmpty(ProfileDir) ? Path.Combine(ProfileDir, "ffmpeg", "ffmpeg.exe") : "",
            !string.IsNullOrEmpty(exeParent) ? Path.Combine(exeParent, "profile", "ffmpeg", "ffmpeg.exe") : "",
            "/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "ffmpeg");
        FfprobePath = ResolveBinary("FOOMINI_FFPROBE",
            !string.IsNullOrEmpty(ProfileDir) ? Path.Combine(ProfileDir, "ffmpeg", "ffprobe.exe") : "",
            !string.IsNullOrEmpty(exeParent) ? Path.Combine(exeParent, "profile", "ffmpeg", "ffprobe.exe") : "",
            "/usr/bin/ffprobe", "/usr/local/bin/ffprobe", "ffprobe");
        FlacPath = ResolveBinary("FOOMINI_FLAC",
            !string.IsNullOrEmpty(FoocolorRoot) ? Path.Combine(FoocolorRoot, "encoders", "flac.exe") : "",
            !string.IsNullOrEmpty(exeParent) ? Path.Combine(exeParent, "encoders", "flac.exe") : "",
            "/usr/bin/flac", "/usr/local/bin/flac", "flac");
        OpusEncPath = ResolveBinary("FOOMINI_OPUSENC",
            !string.IsNullOrEmpty(FoocolorRoot) ? Path.Combine(FoocolorRoot, "encoders", "opusenc.exe") : "",
            !string.IsNullOrEmpty(exeParent) ? Path.Combine(exeParent, "encoders", "opusenc.exe") : "",
            "/usr/bin/opusenc", "/usr/local/bin/opusenc", "opusenc");

        WritableLyricsDir = Path.Combine(DataDir, "lyrics");
        Directory.CreateDirectory(WritableLyricsDir);
        LyricsDirs = new List<string> { WritableLyricsDir };
        foreach (var d in opts.LyricsDirs)
            if (!string.IsNullOrWhiteSpace(d) && !LyricsDirs.Contains(d.TrimEnd('\\', '/'), StringComparer.OrdinalIgnoreCase))
                LyricsDirs.Add(d.TrimEnd('\\', '/'));
        if (!string.IsNullOrEmpty(ProfileDir))
        {
            var pLyr = Path.Combine(ProfileDir, "lyrics");
            if (!LyricsDirs.Contains(pLyr, StringComparer.OrdinalIgnoreCase)) LyricsDirs.Add(pLyr);
        }

        AudioCacheDirs = new List<string>();
        WritableAudioCacheDir = Path.Combine(DataDir, ".foomini-audio-cache");
        Directory.CreateDirectory(WritableAudioCacheDir);
        AudioCacheDirs.Add(WritableAudioCacheDir);
        if (!string.IsNullOrEmpty(ProfileDir))
        {
            var pCache = Path.Combine(ProfileDir, ".foomini-audio-cache");
            if (!AudioCacheDirs.Contains(pCache, StringComparer.OrdinalIgnoreCase)) AudioCacheDirs.Add(pCache);
        }

        StreamCacheDir = Path.Combine(DataDir, ".foomini-stream-cache");
        Directory.CreateDirectory(StreamCacheDir);

        var sqliteSearchRoot = !string.IsNullOrEmpty(FoocolorRoot) ? FoocolorRoot
            : (!string.IsNullOrEmpty(profileParent) && File.Exists(Path.Combine(profileParent, "sqlite3.dll")) ? profileParent : exeParent);
        NativeSqlite.RegisterDllDirectory(sqliteSearchRoot);
        Reload();
    }

    private static string ResolveBinary(string envVar, params string[] candidates)
    {
        var fromEnv = Environment.GetEnvironmentVariable(envVar);
        if (!string.IsNullOrWhiteSpace(fromEnv) && File.Exists(fromEnv)) return fromEnv;
        foreach (var c in candidates)
        {
            if (string.IsNullOrWhiteSpace(c)) continue;
            if (File.Exists(c)) return c;
        }
        // Check PATH
        var leaf = candidates.LastOrDefault() ?? "";
        if (!string.IsNullOrEmpty(leaf))
        {
            var pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (var dir in pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
            {
                var p1 = Path.Combine(dir, leaf);
                if (File.Exists(p1)) return p1;
                if (RuntimeInformation.IsOSPlatform(OSPlatform.Windows))
                {
                    var p2 = Path.Combine(dir, leaf + ".exe");
                    if (File.Exists(p2)) return p2;
                }
            }
        }
        return "";
    }

    public void Reload()
    {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        _cueCache.Clear();
        _embeddedCueCache.Clear();

        bool hasFoocolorPlaylists = !string.IsNullOrEmpty(ProfileDir) && File.Exists(Path.Combine(ProfileDir, "playlists-v2.0", "index.txt"));
        bool hasMusicDirs = Options.MusicDirs.Any(d => !string.IsNullOrWhiteSpace(d) && Directory.Exists(d));

        RunMode = (hasFoocolorPlaylists, hasMusicDirs) switch
        {
            (true, true) => "hybrid-nas",
            (false, true) => "standalone-nas",
            _ => "foocolor",
        };

        // Pre-index NAS music folders by parentDir/fileName so playlist resolution can gracefully recover
        // even if a multi-drive desktop folder was moved under /music/<subfolder> without an explicit PathMap.
        _nasLeafFallback = hasMusicDirs ? BuildNasLeafFallbackIndex(Options.MusicDirs) : new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);

        var metadb = hasFoocolorPlaylists || (!string.IsNullOrEmpty(ProfileDir) && File.Exists(Path.Combine(ProfileDir, "metadb.sqlite")))
            ? LoadMetadbIndex()
            : new Dictionary<string, MetadbRow>(StringComparer.OrdinalIgnoreCase);

        var favs = LoadFavorites();
        var desktopMeta = LoadDesktopLyricsMeta();
        var (exactCacheIdx, leafCacheIdx) = BuildAudioCacheIndex();
        var indexedLyrics = ScanIndexedLyricFiles();

        var newTracksById = new Dictionary<string, TrackItem>(StringComparer.OrdinalIgnoreCase);
        var newPlaylists = new List<PlaylistInfo>();
        var allTrackOrder = new List<TrackItem>();

        // 1. Load Foocolor playlists (works on BOTH Windows PC and Linux NAS via automatic path mapping!)
        if (hasFoocolorPlaylists)
        {
            var plDir = Path.Combine(ProfileDir, "playlists-v2.0");
            var idxFile = Path.Combine(plDir, "index.txt");
            foreach (var rawLine in File.ReadAllLines(idxFile, Encoding.UTF8))
            {
                var line = rawLine.Trim().TrimStart('\uFEFF');
                var colon = line.IndexOf(':');
                if (colon <= 0) continue;
                var plId = line[..colon].Trim();
                var plName = line[(colon + 1)..].Trim();
                if (plName.Contains("视频", StringComparison.OrdinalIgnoreCase)) continue;
                if (plName.Equals("[Foomini 红心]", StringComparison.OrdinalIgnoreCase)) continue;

                var fplite = Path.Combine(plDir, $"playlist-{plId}.fplite");
                if (!File.Exists(fplite)) continue;

                var plInfo = new PlaylistInfo { Id = plId, Name = plName };
                foreach (var entryLine in File.ReadAllLines(fplite, Encoding.UTF8))
                {
                    var el = entryLine.Trim().TrimStart('\uFEFF');
                    if (string.IsNullOrEmpty(el)) continue;

                    string relPath = el;
                    int subsong = 0;
                    var tabIdx = el.LastIndexOf('\t');
                    if (tabIdx > 0 && int.TryParse(el[(tabIdx + 1)..], out var parsedSub))
                    {
                        relPath = el[..tabIdx];
                        subsong = Math.Max(0, parsedSub);
                    }

                    string fsPath = ResolvePlaylistPath(relPath);
                    if (string.IsNullOrEmpty(fsPath) || VideoExtRx.IsMatch(fsPath)) continue;
                    // On Linux NAS with mounted /music, skip unmapped missing files cleanly
                    if (hasMusicDirs && !File.Exists(fsPath)) continue;

                    var trackId = ComputeTrackId(fsPath, subsong);
                    if (!newTracksById.TryGetValue(trackId, out var item))
                    {
                        item = BuildTrackItem(trackId, fsPath, subsong, relPath, metadb);
                        newTracksById[trackId] = item;
                        allTrackOrder.Add(item);
                    }
                    plInfo.TrackIds.Add(trackId);
                    if (string.IsNullOrEmpty(plInfo.CoverTrackId))
                        plInfo.CoverTrackId = trackId;
                }

                if (plInfo.TrackIds.Count > 0)
                    newPlaylists.Add(plInfo);
            }
        }

        // 2. Scan NAS Music Directories (Standalone mode OR Hybrid additions!)
        if (hasMusicDirs)
        {
            var (scannedTracks, dirPlaylists) = FolderScanner.ScanDirectories(
                Options.MusicDirs,
                DataDir,
                FfprobePath,
                ParseCueFileBinarySafe,
                ResolveCueImagePath);

            var addedFromNas = new List<TrackItem>();
            foreach (var st in scannedTracks)
            {
                if (!newTracksById.ContainsKey(st.Id))
                {
                    newTracksById[st.Id] = st;
                    allTrackOrder.Add(st);
                    addedFromNas.Add(st);
                }
            }

            if (!hasFoocolorPlaylists)
            {
                // Standalone NAS mode: "所有单曲" first + folder playlists!
                if (allTrackOrder.Count > 0)
                {
                    newPlaylists.Add(new PlaylistInfo
                    {
                        Id = "all-tracks",
                        Name = "所有单曲",
                        TrackIds = allTrackOrder.Select(t => t.Id).ToList(),
                        CoverTrackId = allTrackOrder[0].Id,
                    });
                }
                foreach (var dp in dirPlaylists)
                {
                    if (dp.TrackIds.Count > 0) newPlaylists.Add(dp);
                }
            }
            else if (addedFromNas.Count > 0)
            {
                // Hybrid NAS mode: append newly dropped NAS tracks into a dedicated playlist + "所有单曲"
                var allPl = newPlaylists.FirstOrDefault(p => p.Name == "所有单曲");
                if (allPl != null)
                {
                    foreach (var t in addedFromNas) allPl.TrackIds.Add(t.Id);
                }
                newPlaylists.Add(new PlaylistInfo
                {
                    Id = "nas-new",
                    Name = "NAS 新增曲目",
                    TrackIds = addedFromNas.Select(t => t.Id).ToList(),
                    CoverTrackId = addedFromNas[0].Id,
                });
            }
        }

        // Build album summaries
        var albumGroups = new Dictionary<string, AlbumSummary>(StringComparer.OrdinalIgnoreCase);
        foreach (var t in allTrackOrder)
        {
            var albName = string.IsNullOrWhiteSpace(t.Album) ? "未知专辑" : t.Album.Trim();
            if (!albumGroups.TryGetValue(albName, out var grp))
            {
                grp = new AlbumSummary
                {
                    Name = albName,
                    Artist = !string.IsNullOrWhiteSpace(t.AlbumArtist) ? t.AlbumArtist : t.Artist,
                    CoverTrackId = t.Id,
                };
                albumGroups[albName] = grp;
            }
            grp.TrackIds.Add(t.Id);
            grp.TrackCount++;
            if (t.IsHiRes) grp.IsHiRes = true;
            if (t.IsDsd) grp.IsDsd = true;
        }

        var sortedAlbums = albumGroups.Values
            .OrderByDescending(a => a.TrackCount)
            .ThenBy(a => a.Name, StringComparer.OrdinalIgnoreCase)
            .ToList();

        lock (_lock)
        {
            _tracksById = newTracksById;
            _allTracks = allTrackOrder;
            _playlists = newPlaylists;
            _albums = sortedAlbums;
            _favorites = favs;
            _instrumentalKeys = desktopMeta.Instrumental;
            _preferExternalKeys = desktopMeta.PreferExternal;
            _lyricOffsetByKey = desktopMeta.Offsets;
            _manualChorusByKey = desktopMeta.ManualChorus;
            _lyricsMetaOverlay = desktopMeta.Overlay;
            _audioCacheByExactKey = exactCacheIdx;
            _audioCacheByLeafKey = leafCacheIdx;
            _indexedLyricFiles = indexedLyrics;
            LastLoadedUtc = DateTime.UtcNow;
        }

        Console.WriteLine($"[FoominiCast] Mode={RunMode} | Loaded {allTrackOrder.Count} tracks, {newPlaylists.Count} playlists, {sortedAlbums.Count} albums, {FavoriteCount} favorites, {CachedWaveformCount} waveforms, {indexedLyrics.Count} lyrics in {sw.ElapsedMilliseconds}ms");
    }

    /// <summary>
    /// Maps Windows / Foocolor relative playlist paths cleanly onto either Windows OR Linux NAS mounted paths!
    /// </summary>
    public string ResolvePlaylistPath(string raw)
    {
        var p = (raw ?? "").Trim();
        if (p.StartsWith("file:///", StringComparison.OrdinalIgnoreCase)) p = p[8..];
        else if (p.StartsWith("file://", StringComparison.OrdinalIgnoreCase)) p = p[7..];
        if (p.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
            || p.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
            || p.StartsWith("unpack://", StringComparison.OrdinalIgnoreCase))
            return "";

        // 1. Explicit PathMaps (e.g. D:\Music=/music ; ..\music=/music ; D:\Qmusic=/music/Qmusic)
        //    Also matches Foocolor portable relative paths like "..\music\..." against "D:\Music=/music"!
        var slashNorm = p.Replace('\\', '/');
        var strippedRel = slashNorm.Trim();
        while (strippedRel.StartsWith("../", StringComparison.Ordinal)) strippedRel = strippedRel[3..];
        while (strippedRel.StartsWith("./", StringComparison.Ordinal)) strippedRel = strippedRel[2..];

        foreach (var (fromRaw, toRaw) in Options.PathMaps)
        {
            var fromNorm = fromRaw.Trim().Replace('\\', '/').TrimEnd('/');
            var toNorm = toRaw.Trim().Replace('\\', '/').TrimEnd('/');
            if (string.IsNullOrEmpty(fromNorm)) continue;

            string? tail = null;
            if (slashNorm.StartsWith(fromNorm + "/", StringComparison.OrdinalIgnoreCase)
                || slashNorm.Equals(fromNorm, StringComparison.OrdinalIgnoreCase))
            {
                tail = slashNorm[fromNorm.Length..].TrimStart('/');
            }
            else if (fromNorm.Length >= 3 && char.IsLetter(fromNorm[0]) && fromNorm[1] == ':' && fromNorm[2] == '/')
            {
                // Strip drive letter from "D:/Music" -> "music" so Foocolor's "../music/..." matches!
                var fromNoDrive = fromNorm[3..].Trim('/');
                if (!string.IsNullOrEmpty(fromNoDrive)
                    && (strippedRel.StartsWith(fromNoDrive + "/", StringComparison.OrdinalIgnoreCase)
                        || strippedRel.Equals(fromNoDrive, StringComparison.OrdinalIgnoreCase)))
                {
                    tail = strippedRel[fromNoDrive.Length..].TrimStart('/');
                }
            }

            if (tail != null)
            {
                var found = ResolveExistingPathSmart(toNorm, tail);
                if (found != null) return found;
            }
        }

        // 2. Smart automatic mapping for NAS mounted MusicDirs (e.g. "..\music\AIR\..." or "D:\Music\AIR\..." -> "/music/AIR/...")
        if (Options.MusicDirs.Count > 0)
        {
            var relCandidates = ExtractRelativeMusicTails(slashNorm);
            foreach (var dir in Options.MusicDirs)
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                foreach (var tail in relCandidates)
                {
                    var found = ResolveExistingPathSmart(dir, tail);
                    if (found != null) return found;
                }
            }

            // 2b. Unique parent/filename fallback inside mounted MusicDirs (handles reorganized multi-drive folders!)
            var leafKey = BuildParentFileKey(slashNorm);
            if (!string.IsNullOrEmpty(leafKey) && _nasLeafFallback.TryGetValue(leafKey, out var uniqueHit) && !string.IsNullOrEmpty(uniqueHit) && File.Exists(uniqueHit))
                return uniqueHit;
        }

        // 3. Direct native path resolution (Windows Foocolor portable mode)
        var nativeP = p.Replace('/', Path.DirectorySeparatorChar).Replace('\\', Path.DirectorySeparatorChar);
        if (Path.IsPathRooted(nativeP)) return Path.GetFullPath(nativeP);
        if (!string.IsNullOrEmpty(FoocolorRoot))
        {
            var cand1 = Path.GetFullPath(Path.Combine(FoocolorRoot, nativeP));
            if (File.Exists(cand1)) return cand1;
            var cand2 = Path.GetFullPath(Path.Combine(ProfileDir, nativeP));
            if (File.Exists(cand2)) return cand2;
            return cand1;
        }
        return nativeP;
    }

    /// <summary>
    /// Joins baseDir + slashTail and verifies existence; on case-sensitive Linux filesystems,
    /// falls back to segment-by-segment case-insensitive matching so Windows playlist casing still resolves!
    /// </summary>
    private static string? ResolveExistingPathSmart(string baseDir, string slashTail)
    {
        var direct = string.IsNullOrEmpty(slashTail)
            ? baseDir
            : Path.Combine(baseDir, slashTail.Replace('/', Path.DirectorySeparatorChar));
        if (File.Exists(direct)) return Path.GetFullPath(direct);

        if (RuntimeInformation.IsOSPlatform(OSPlatform.Windows) || !Directory.Exists(baseDir) || string.IsNullOrEmpty(slashTail))
            return null;

        var cur = baseDir;
        var segs = slashTail.Split('/', StringSplitOptions.RemoveEmptyEntries);
        for (int i = 0; i < segs.Length; i++)
        {
            var seg = segs[i];
            var nextExact = Path.Combine(cur, seg);
            bool isLast = i == segs.Length - 1;
            if (isLast ? File.Exists(nextExact) : Directory.Exists(nextExact))
            {
                cur = nextExact;
                continue;
            }
            string? matched = null;
            try
            {
                var entries = isLast ? Directory.EnumerateFiles(cur) : Directory.EnumerateDirectories(cur);
                foreach (var entry in entries)
                {
                    if (string.Equals(Path.GetFileName(entry), seg, StringComparison.OrdinalIgnoreCase))
                    {
                        matched = entry;
                        break;
                    }
                }
            }
            catch { return null; }
            if (matched == null) return null;
            cur = matched;
        }
        return File.Exists(cur) ? cur : null;
    }

    private static List<string> ExtractRelativeMusicTails(string slashPath)
    {
        var list = new List<string>();
        var s = slashPath.Trim();
        // Strip leading "../" segments
        while (s.StartsWith("../", StringComparison.Ordinal)) s = s[3..];
        while (s.StartsWith("./", StringComparison.Ordinal)) s = s[2..];
        // Strip Windows drive "G:/"
        if (s.Length >= 3 && char.IsLetter(s[0]) && s[1] == ':' && s[2] == '/') s = s[3..];
        s = s.TrimStart('/');
        if (!string.IsNullOrEmpty(s)) list.Add(s);

        // If starts with known top-level library folder, also emit stripped tail (e.g. /music mounted at D:\Music)
        var firstSlash = s.IndexOf('/');
        if (firstSlash > 0)
        {
            var head = s[..firstSlash];
            if (head.Equals("music", StringComparison.OrdinalIgnoreCase)
                || head.Equals("qmusic", StringComparison.OrdinalIgnoreCase)
                || head.Equals("baidunetdiskdownloads", StringComparison.OrdinalIgnoreCase)
                || head.Equals("迅雷下载", StringComparison.OrdinalIgnoreCase)
                || head.Equals("cloudmusic", StringComparison.OrdinalIgnoreCase)
                || head.Equals("main", StringComparison.OrdinalIgnoreCase)
                || head.Equals("baidu", StringComparison.OrdinalIgnoreCase)
                || head.Equals("xunlei", StringComparison.OrdinalIgnoreCase))
            {
                var subTail = s[(firstSlash + 1)..];
                if (!string.IsNullOrEmpty(subTail) && !list.Contains(subTail, StringComparer.OrdinalIgnoreCase))
                    list.Add(subTail);

                // Handle two-level mounted prefix like "/music/main/AIR/..." -> "AIR/..."
                var secondSlash = subTail.IndexOf('/');
                if (secondSlash > 0)
                {
                    var head2 = subTail[..secondSlash];
                    if (head2.Equals("main", StringComparison.OrdinalIgnoreCase)
                        || head2.Equals("baidu", StringComparison.OrdinalIgnoreCase)
                        || head2.Equals("qmusic", StringComparison.OrdinalIgnoreCase)
                        || head2.Equals("qmusic_d", StringComparison.OrdinalIgnoreCase)
                        || head2.Equals("xunlei", StringComparison.OrdinalIgnoreCase)
                        || head2.Equals("cloudmusic", StringComparison.OrdinalIgnoreCase))
                    {
                        var deeper = subTail[(secondSlash + 1)..];
                        if (!string.IsNullOrEmpty(deeper) && !list.Contains(deeper, StringComparer.OrdinalIgnoreCase))
                            list.Add(deeper);
                    }
                }
            }
        }
        return list;
    }

    public static string BuildParentFileKey(string slashPath)
    {
        var s = (slashPath ?? "").Trim().Replace('\\', '/').TrimEnd('/');
        if (s.StartsWith("file:///", StringComparison.OrdinalIgnoreCase)) s = s[8..];
        else if (s.StartsWith("file://", StringComparison.OrdinalIgnoreCase)) s = s[7..];
        var last = s.LastIndexOf('/');
        if (last <= 0 || last + 1 >= s.Length) return "";
        var prev = s.LastIndexOf('/', last - 1);
        var seg = prev >= 0 ? s[(prev + 1)..] : s;
        return seg.ToLowerInvariant();
    }

    private static Dictionary<string, string?> BuildNasLeafFallbackIndex(IReadOnlyList<string> musicDirs)
    {
        var map = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
        foreach (var rawRoot in musicDirs)
        {
            var root = (rawRoot ?? "").Trim();
            if (string.IsNullOrEmpty(root) || !Directory.Exists(root)) continue;
            var stack = new Stack<string>();
            stack.Push(root);
            while (stack.Count > 0)
            {
                var dir = stack.Pop();
                string[] files;
                try { files = Directory.GetFiles(dir); } catch { continue; }
                foreach (var f in files)
                {
                    var key = BuildParentFileKey(f);
                    if (string.IsNullOrEmpty(key)) continue;
                    if (!map.ContainsKey(key)) map[key] = f;
                    else map[key] = null; // ambiguous duplicate -> disable fallback for this leaf
                }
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
        return map;
    }

    private static (int subsong, string fsPath) ParseMetadbKey(string key)
    {
        var plus = key.IndexOf('+');
        int sub = 0;
        string rest = key;
        if (plus > 0 && int.TryParse(key[..plus], out var s))
        {
            sub = s;
            rest = key[(plus + 1)..];
        }
        if (rest.StartsWith("file:///", StringComparison.OrdinalIgnoreCase)) rest = rest[8..];
        else if (rest.StartsWith("file://", StringComparison.OrdinalIgnoreCase)) rest = rest[7..];
        return (sub, rest.Replace('\\', '/'));
    }

    private sealed class MetadbRow
    {
        public double Duration;
        public long Size;
        public Dictionary<string, string> Meta = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, string> Info = new(StringComparer.OrdinalIgnoreCase);
    }

    private Dictionary<string, MetadbRow> LoadMetadbIndex()
    {
        var map = new Dictionary<string, MetadbRow>(StringComparer.OrdinalIgnoreCase);
        var mdb = Path.Combine(ProfileDir, "metadb.sqlite");
        if (string.IsNullOrEmpty(ProfileDir) || !File.Exists(mdb)) return map;

        try
        {
            using var db = new NativeSqlite(mdb);
            db.Query("SELECT name, info, size FROM metadb", row =>
            {
                var name = row.GetString(0);
                var blob = row.GetBlob(1);
                var size = row.GetInt64(2);
                if (string.IsNullOrEmpty(name) || blob.Length < 24) return;
                var parsed = ParseFoobarInfoBlob(blob, size);
                var (sub, fsSlash) = ParseMetadbKey(name);
                map[$"{sub}|{fsSlash.ToLowerInvariant()}"] = parsed;
                // Also index by relative music tail so Linux NAS mapped paths hit metadb.sqlite too!
                foreach (var tail in ExtractRelativeMusicTails(fsSlash))
                {
                    map[$"rel|{sub}|{tail.ToLowerInvariant()}"] = parsed;
                }
            });
        }
        catch (Exception ex)
        {
            Console.WriteLine($"[FoominiCast] Warning reading metadb.sqlite: {ex.Message}");
        }
        return map;
    }

    private static MetadbRow ParseFoobarInfoBlob(byte[] blob, long size)
    {
        var res = new MetadbRow { Size = size };
        if (blob.Length < 24) return res;
        res.Duration = BitConverter.ToDouble(blob, 0);
        if (double.IsNaN(res.Duration) || double.IsInfinity(res.Duration) || res.Duration < 0) res.Duration = 0;

        int pos = 24;
        while (pos < blob.Length)
        {
            if (blob[pos] == 0) { pos++; break; }
            var key = ReadNullTermUtf8(blob, ref pos);
            if (string.IsNullOrEmpty(key)) break;
            var vals = new List<string>();
            while (pos < blob.Length && blob[pos] != 0) vals.Add(ReadNullTermUtf8(blob, ref pos));
            if (pos < blob.Length && blob[pos] == 0) pos++;
            if (vals.Count > 0) res.Meta[key] = string.Join(" / ", vals);
        }

        while (pos < blob.Length)
        {
            if (blob[pos] == 0) break;
            var key = ReadNullTermUtf8(blob, ref pos);
            if (string.IsNullOrEmpty(key) || pos >= blob.Length) break;
            var val = ReadNullTermUtf8(blob, ref pos);
            res.Info[key] = val;
        }
        return res;
    }

    private static string ReadNullTermUtf8(byte[] data, ref int pos)
    {
        int start = pos;
        while (pos < data.Length && data[pos] != 0) pos++;
        var s = pos > start ? Encoding.UTF8.GetString(data, start, pos - start) : string.Empty;
        if (pos < data.Length && data[pos] == 0) pos++;
        return s;
    }

    private TrackItem BuildTrackItem(string trackId, string fsPath, int subsong, string origPlaylistRel, Dictionary<string, MetadbRow> metadb)
    {
        var ext = Path.GetExtension(fsPath).TrimStart('.').ToLowerInvariant();
        var item = new TrackItem
        {
            Id = trackId,
            RawPath = "file://" + fsPath,
            FsPath = fsPath,
            DesktopSourcePath = origPlaylistRel,
            Subsong = subsong,
            Ext = ext,
            IsCue = ext == "cue",
            Title = Path.GetFileNameWithoutExtension(fsPath),
            Artist = "未知艺术家",
            Album = Path.GetFileName(Path.GetDirectoryName(fsPath) ?? "") ?? "",
        };

        var normSlash = fsPath.Replace('\\', '/').ToLowerInvariant();
        MetadbRow? row = null;
        if (!metadb.TryGetValue($"{subsong}|{normSlash}", out row) && subsong > 0)
            metadb.TryGetValue($"0|{normSlash}", out row);

        if (row == null)
        {
            foreach (var tail in ExtractRelativeMusicTails(origPlaylistRel.Replace('\\', '/')))
            {
                if (metadb.TryGetValue($"rel|{subsong}|{tail.ToLowerInvariant()}", out row)) break;
                if (subsong > 0 && metadb.TryGetValue($"rel|0|{tail.ToLowerInvariant()}", out row)) break;
            }
        }

        if (row != null)
        {
            item.Duration = Math.Round(row.Duration, 3);
            item.FileSize = row.Size;
            if (row.Meta.TryGetValue("title", out var t) && !string.IsNullOrWhiteSpace(t)) item.Title = t;
            if (row.Meta.TryGetValue("artist", out var a) && !string.IsNullOrWhiteSpace(a)) item.Artist = a;
            else if (row.Meta.TryGetValue("performer", out var pf) && !string.IsNullOrWhiteSpace(pf)) item.Artist = pf;
            if (row.Meta.TryGetValue("album", out var al) && !string.IsNullOrWhiteSpace(al)) item.Album = al;
            if (row.Meta.TryGetValue("album artist", out var aa)) item.AlbumArtist = aa;
            if (row.Meta.TryGetValue("tracknumber", out var tn)) item.TrackNumber = tn;
            if (row.Meta.TryGetValue("discnumber", out var dn)) item.DiscNumber = dn;
            if (row.Meta.TryGetValue("date", out var dt)) item.Date = dt;

            if (row.Info.TryGetValue("samplerate", out var srS) && int.TryParse(srS, out var sr)) item.SampleRate = sr;
            if (row.Info.TryGetValue("bitspersample", out var bdS) && int.TryParse(bdS, out var bd)) item.BitDepth = bd;
            if (row.Info.TryGetValue("channels", out var chS) && int.TryParse(chS, out var ch)) item.Channels = ch;
            if (row.Info.TryGetValue("bitrate", out var brS) && int.TryParse(brS, out var br)) item.Bitrate = br;
            if (row.Info.TryGetValue("codec", out var co)) item.Codec = co;
        }
        else if (File.Exists(fsPath))
        {
            try { item.FileSize = new FileInfo(fsPath).Length; } catch { }
        }

        if (string.IsNullOrEmpty(item.Codec))
            item.Codec = ext.ToUpperInvariant();

        item.IsDsd = ext is "dsf" or "dff" or "wsd" or "dst"
                     || item.Codec.Contains("DSD", StringComparison.OrdinalIgnoreCase)
                     || item.Codec.Contains("DST", StringComparison.OrdinalIgnoreCase);

        if (item.IsDsd && item.SampleRate == 0) item.SampleRate = 2822400;
        if (item.IsDsd && item.BitDepth == 0) item.BitDepth = 1;
        item.IsHiRes = item.IsDsd || (item.BitDepth >= 24 && item.SampleRate >= 48000);

        if (item.IsCue) ResolveCueInfo(item);
        else if (item.Subsong > 0 && ext is "flac" or "tak" or "ape" or "wv" or "tta" or "mka") ResolveEmbeddedCueInfo(item);
        return item;
    }

    private void ResolveEmbeddedCueInfo(TrackItem item)
    {
        try
        {
            if (string.IsNullOrEmpty(item.FsPath) || !File.Exists(item.FsPath)) return;
            var entries = _embeddedCueCache.GetOrAdd(item.FsPath, ParseEmbeddedCueEntries);
            if (entries.Count < 2) return;

            int sub = Math.Max(1, item.Subsong);
            int idx = entries.FindIndex(e => e.Num == sub);
            if (idx < 0) idx = Math.Clamp(sub - 1, 0, entries.Count - 1);
            var target = entries[idx];

            double startSec = target.Index01 ?? target.Index00 ?? 0.0;
            var next = idx + 1 < entries.Count ? entries[idx + 1] : null;
            double? cueNext = next != null ? (next.Index00 ?? next.Index01) : null;

            double? endSec = null;
            if (cueNext.HasValue && cueNext.Value > startSec + 1.0)
            {
                endSec = cueNext.Value;
                if (item.Duration <= 1) item.Duration = Math.Round(endSec.Value - startSec, 3);
            }
            else if (item.Duration > 4)
            {
                endSec = startSec + item.Duration;
            }

            item.IsEmbeddedCue = true;
            item.CueImagePath = item.FsPath;
            item.CueStartSec = Math.Max(0, startSec);
            item.CueEndSec = endSec.HasValue && endSec.Value > startSec + 1.0 ? endSec : null;
        }
        catch { }
    }

    private List<CueTrackEntry> ParseEmbeddedCueEntries(string audioPath)
    {
        var ext = Path.GetExtension(audioPath).ToLowerInvariant();
        try
        {
            if (ext == ".flac")
            {
                var fromFlac = ParseFlacEmbeddedCue(audioPath);
                if (fromFlac.Count >= 2) return fromFlac;
            }
            if (ext is ".tak" or ".ape" or ".wv" or ".tta")
            {
                var fromApe = ParseApev2EmbeddedCue(audioPath);
                if (fromApe.Count >= 2) return fromApe;
            }
            if (!string.IsNullOrEmpty(FfprobePath) && (File.Exists(FfprobePath) || FfprobePath == "ffprobe"))
            {
                var fromProbe = ParseChaptersViaFfprobe(audioPath, FfprobePath);
                if (fromProbe.Count >= 2) return fromProbe;
            }
        }
        catch { }
        return new List<CueTrackEntry>();
    }

    private static List<CueTrackEntry> ParseFlacEmbeddedCue(string path)
    {
        var result = new List<CueTrackEntry>();
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        Span<byte> sig = stackalloc byte[4];
        if (fs.Read(sig) < 4 || Encoding.ASCII.GetString(sig) != "fLaC") return result;

        int sampleRate = 44100;
        string? vorbisCue = null;
        var blockEntries = new List<CueTrackEntry>();

        Span<byte> hdr = stackalloc byte[4];
        while (fs.Read(hdr) == 4)
        {
            bool isLast = (hdr[0] & 0x80) != 0;
            int type = hdr[0] & 0x7F;
            int len = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3];
            if (type == 0 && len >= 18)
            {
                var buf = new byte[len];
                if (fs.Read(buf, 0, len) == len)
                {
                    int sr = (buf[10] << 12) | (buf[11] << 4) | ((buf[12] >> 4) & 0x0F);
                    if (sr > 0) sampleRate = sr;
                }
            }
            else if (type == 4 && len > 8 && len < 2_000_000)
            {
                var buf = new byte[len];
                if (fs.Read(buf, 0, len) == len)
                {
                    int p = 0;
                    int vLen = (int)System.Buffers.Binary.BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan(p, 4)); p += 4 + vLen;
                    if (p + 4 <= len)
                    {
                        int cnt = (int)System.Buffers.Binary.BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan(p, 4)); p += 4;
                        for (int i = 0; i < cnt && p + 4 <= len; i++)
                        {
                            int cLen = (int)System.Buffers.Binary.BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan(p, 4)); p += 4;
                            if (cLen <= 0 || p + cLen > len) break;
                            var kv = Encoding.UTF8.GetString(buf, p, cLen); p += cLen;
                            var eq = kv.IndexOf('=');
                            if (eq > 0 && kv[..eq].Equals("CUESHEET", StringComparison.OrdinalIgnoreCase))
                                vorbisCue = kv[(eq + 1)..];
                        }
                    }
                }
            }
            else if (type == 5 && len >= 396 && len < 512_000)
            {
                // Native FLAC METADATA_BLOCK_CUESHEET
                var buf = new byte[len];
                if (fs.Read(buf, 0, len) == len)
                {
                    int p = 128 + 8 + 1 + 258; // catalog + lead-in + flags + reserved = 395 bytes
                    if (p < len)
                    {
                        int numTracks = buf[p++];
                        for (int t = 0; t < numTracks && p + 36 <= len; t++)
                        {
                            ulong trackOffset = System.Buffers.Binary.BinaryPrimitives.ReadUInt64BigEndian(buf.AsSpan(p, 8)); p += 8;
                            int trackNum = buf[p++];
                            p += 12; // ISRC
                            byte flags = buf[p++];
                            p += 13; // reserved
                            int numIdx = buf[p++];
                            bool isAudio = (flags & 0x80) == 0;
                            double? idx00 = null;
                            double? idx01 = null;
                            for (int k = 0; k < numIdx && p + 12 <= len; k++)
                            {
                                ulong idxOff = System.Buffers.Binary.BinaryPrimitives.ReadUInt64BigEndian(buf.AsSpan(p, 8)); p += 8;
                                int idxNum = buf[p++];
                                p += 3; // reserved
                                double sec = (trackOffset + idxOff) / (double)sampleRate;
                                if (idxNum == 0) idx00 = sec;
                                else if (idxNum == 1) idx01 = sec;
                            }
                            if (isAudio && trackNum >= 1 && trackNum <= 99)
                            {
                                blockEntries.Add(new CueTrackEntry
                                {
                                    Num = trackNum,
                                    Index00 = idx00,
                                    Index01 = idx01 ?? (trackOffset / (double)sampleRate),
                                });
                            }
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

        if (!string.IsNullOrWhiteSpace(vorbisCue))
        {
            var parsed = ParseCueSheetText(vorbisCue);
            if (parsed.Count >= 2) return parsed;
        }
        return blockEntries;
    }

    private static List<CueTrackEntry> ParseApev2EmbeddedCue(string path)
    {
        var result = new List<CueTrackEntry>();
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (fs.Length < 64) return result;
        fs.Position = fs.Length - 32;
        Span<byte> footer = stackalloc byte[32];
        if (fs.Read(footer) < 32 || Encoding.ASCII.GetString(footer[..8]) != "APETAGEX") return result;
        uint tagSize = System.Buffers.Binary.BinaryPrimitives.ReadUInt32LittleEndian(footer[12..16]);
        uint itemCount = System.Buffers.Binary.BinaryPrimitives.ReadUInt32LittleEndian(footer[16..20]);
        if (tagSize < 32 || tagSize > 16_000_000 || itemCount == 0 || itemCount > 512) return result;
        long start = fs.Length - tagSize;
        if (start < 0) return result;
        fs.Position = start;
        var buf = new byte[tagSize - 32];
        int read = fs.Read(buf, 0, buf.Length);
        int pos = 0;
        for (int i = 0; i < itemCount && pos + 10 < read; i++)
        {
            uint valLen = System.Buffers.Binary.BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan(pos, 4));
            pos += 8;
            int kStart = pos;
            while (pos < read && buf[pos] != 0) pos++;
            var key = Encoding.UTF8.GetString(buf, kStart, pos - kStart);
            pos++;
            if (pos + valLen > read) break;
            if (key.Equals("CUESHEET", StringComparison.OrdinalIgnoreCase) && valLen > 20)
            {
                var cueBytes = new byte[valLen];
                Buffer.BlockCopy(buf, pos, cueBytes, 0, (int)valLen);
                var texts = DecodeCueBytesAllCandidates(cueBytes);
                if (texts.Count > 0)
                {
                    var parsed = ParseCueSheetText(texts[0]);
                    if (parsed.Count >= 2) return parsed;
                }
            }
            pos += (int)valLen;
        }
        return result;
    }

    private static List<CueTrackEntry> ParseChaptersViaFfprobe(string path, string ffprobePath)
    {
        var list = new List<CueTrackEntry>();
        try
        {
            var psi = new System.Diagnostics.ProcessStartInfo(ffprobePath)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            foreach (var a in new[] { "-v", "quiet", "-print_format", "json", "-show_chapters", path })
                psi.ArgumentList.Add(a);
            using var proc = System.Diagnostics.Process.Start(psi);
            if (proc == null) return list;
            var json = proc.StandardOutput.ReadToEnd();
            proc.WaitForExit(5000);
            if (string.IsNullOrWhiteSpace(json)) return list;
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.TryGetProperty("chapters", out var chs) && chs.ValueKind == JsonValueKind.Array)
            {
                int num = 1;
                foreach (var c in chs.EnumerateArray())
                {
                    if (c.TryGetProperty("start_time", out var stEl) && double.TryParse(stEl.GetString(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var st))
                    {
                        list.Add(new CueTrackEntry { Num = num++, Index01 = st });
                    }
                }
            }
        }
        catch { }
        return list;
    }

    private void ResolveCueInfo(TrackItem item)
    {
        try
        {
            var entries = _cueCache.GetOrAdd(item.FsPath, ParseCueFileBinarySafe);
            if (entries.Count == 0) return;

            int sub = Math.Max(1, item.Subsong);
            int idx = entries.FindIndex(e => e.Num == sub);
            if (idx < 0) idx = Math.Clamp(sub - 1, 0, entries.Count - 1);
            var target = entries[idx];

            var cueDir = Path.GetDirectoryName(item.FsPath) ?? "";
            var cueBase = Path.GetFileName(item.FsPath);
            item.CueImagePath = ResolveCueImagePath(cueDir, cueBase, target.FileCandidates);

            double startSec = target.Index01 ?? target.Index00 ?? 0.0;
            var next = idx + 1 < entries.Count ? entries[idx + 1] : null;
            bool sameFileNext = next != null && (string.IsNullOrEmpty(next.File) || string.IsNullOrEmpty(target.File) || string.Equals(next.File, target.File, StringComparison.OrdinalIgnoreCase));
            double? cueNext = sameFileNext ? (next!.Index00 ?? next.Index01) : null;

            double? endSec = null;
            if (item.Duration > 4)
            {
                endSec = startSec + item.Duration;
                if (cueNext.HasValue && cueNext.Value > startSec + 2 && Math.Abs(cueNext.Value - endSec.Value) <= 3.5)
                    endSec = cueNext.Value;
            }
            else if (cueNext.HasValue && cueNext.Value > startSec + 2)
            {
                endSec = cueNext.Value;
                item.Duration = Math.Round(endSec.Value - startSec, 3);
            }

            item.CueStartSec = Math.Max(0, startSec);
            item.CueEndSec = endSec.HasValue && endSec.Value > startSec + 1 ? endSec : null;
        }
        catch { }
    }

    public static List<CueTrackEntry> ParseCueFileBinarySafe(string cuePath)
    {
        if (!File.Exists(cuePath)) return new();
        var bytes = File.ReadAllBytes(cuePath);
        if (bytes.Length == 0) return new();

        var texts = DecodeCueBytesAllCandidates(bytes);
        if (texts.Count == 0) return new();

        var primary = ParseCueSheetText(texts[0]);
        for (int t = 1; t < texts.Count; t++)
        {
            var alt = ParseCueSheetText(texts[t]);
            for (int i = 0; i < primary.Count && i < alt.Count; i++)
            {
                if (!string.IsNullOrWhiteSpace(alt[i].File) && !primary[i].FileCandidates.Contains(alt[i].File))
                    primary[i].FileCandidates.Add(alt[i].File);
            }
        }
        return primary;
    }

    private static List<string> DecodeCueBytesAllCandidates(byte[] bytes)
    {
        var result = new List<string>();
        if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE) { result.Add(Encoding.Unicode.GetString(bytes, 2, bytes.Length - 2)); return result; }
        if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF) { result.Add(Encoding.BigEndianUnicode.GetString(bytes, 2, bytes.Length - 2)); return result; }
        if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF) { result.Add(Encoding.UTF8.GetString(bytes, 3, bytes.Length - 3)); return result; }
        try { result.Add(new UTF8Encoding(false, true).GetString(bytes)); return result; } catch { }

        foreach (var cp in new[] { "gb18030", "shift_jis", "big5" })
        {
            try
            {
                var s = Encoding.GetEncoding(cp).GetString(bytes);
                if (!result.Contains(s)) result.Add(s);
            }
            catch { }
        }
        result.Add(Encoding.Latin1.GetString(bytes));
        return result;
    }

    private static List<CueTrackEntry> ParseCueSheetText(string text)
    {
        var entries = new List<CueTrackEntry>();
        string curFile = "";
        CueTrackEntry? cur = null;

        foreach (var rawLine in text.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None))
        {
            var line = rawLine.Trim().TrimStart('\uFEFF');
            if (string.IsNullOrEmpty(line)) continue;

            var fm = Regex.Match(line, "^FILE\\s+(?:\"([^\"]+)\"|(\\S+))", RegexOptions.IgnoreCase);
            if (fm.Success)
            {
                curFile = (fm.Groups[1].Success ? fm.Groups[1].Value : fm.Groups[2].Value).Trim();
                continue;
            }
            var tm = Regex.Match(line, @"^TRACK\s+(\d+)\s+AUDIO", RegexOptions.IgnoreCase);
            if (tm.Success)
            {
                cur = new CueTrackEntry
                {
                    Num = int.Parse(tm.Groups[1].Value),
                    File = curFile,
                    FileCandidates = string.IsNullOrEmpty(curFile) ? new() : new() { curFile },
                };
                entries.Add(cur);
                continue;
            }
            if (cur != null)
            {
                var im = Regex.Match(line, @"^INDEX\s+(\d{1,2})\s+(\d{1,3}):(\d{1,2}):(\d{1,2})", RegexOptions.IgnoreCase);
                if (im.Success)
                {
                    int idxNum = int.Parse(im.Groups[1].Value);
                    double sec = int.Parse(im.Groups[2].Value) * 60 + int.Parse(im.Groups[3].Value) + int.Parse(im.Groups[4].Value) / 75.0;
                    if (idxNum == 0) cur.Index00 = sec;
                    else if (idxNum == 1) cur.Index01 = sec;
                }
            }
        }
        return entries;
    }

    public static string? ResolveCueImagePath(string cueDir, string cueBase, List<string> declaredFiles)
    {
        if (string.IsNullOrEmpty(cueDir) || !Directory.Exists(cueDir)) return null;
        foreach (var cand in declaredFiles)
        {
            var candNative = cand.Replace('\\', Path.DirectorySeparatorChar).Replace('/', Path.DirectorySeparatorChar);
            var full = Path.GetFullPath(Path.Combine(cueDir, candNative));
            if (File.Exists(full)) return full;
            var leaf = Path.GetFileName(candNative);
            if (!string.IsNullOrEmpty(leaf))
            {
                var direct = Path.Combine(cueDir, leaf);
                if (File.Exists(direct)) return direct;
            }
        }

        var dirs = new List<string> { cueDir };
        if (Path.GetFileName(cueDir).Equals("CUE", StringComparison.OrdinalIgnoreCase))
        {
            var parent = Path.GetDirectoryName(cueDir);
            if (!string.IsNullOrEmpty(parent) && Directory.Exists(parent)) dirs.Add(parent);
        }

        var cueStem1 = Regex.Replace(cueBase, @"\.cue$", "", RegexOptions.IgnoreCase).ToLowerInvariant();
        var cueStem2 = AudioImageExtRx.Replace(cueStem1, "");
        var declaredStems = declaredFiles.Select(f => Path.GetFileNameWithoutExtension(f.Replace('\\', '/')).ToLowerInvariant()).Where(s => !string.IsNullOrEmpty(s)).ToHashSet();

        foreach (var dir in dirs)
        {
            var audioFiles = Directory.GetFiles(dir).Where(f => AudioImageExtRx.IsMatch(f)).ToList();
            if (audioFiles.Count == 0) continue;

            var byFull = audioFiles.FirstOrDefault(f => Path.GetFileName(f).Equals(cueStem1, StringComparison.OrdinalIgnoreCase));
            if (byFull != null) return byFull;

            var byDeclStem = audioFiles.FirstOrDefault(f => declaredStems.Contains(Path.GetFileNameWithoutExtension(f).ToLowerInvariant()));
            if (byDeclStem != null) return byDeclStem;

            var byStem = audioFiles.FirstOrDefault(f =>
            {
                var fs = Path.GetFileNameWithoutExtension(f).ToLowerInvariant();
                return fs == cueStem1 || (!string.IsNullOrEmpty(cueStem2) && fs == cueStem2);
            });
            if (byStem != null) return byStem;

            if (audioFiles.Count == 1) return audioFiles[0];
            return audioFiles[0];
        }
        return null;
    }

    private sealed class CastFavoritesDelta
    {
        public List<string> Added { get; set; } = new();
        public List<string> Removed { get; set; } = new();
    }

    private HashSet<string> LoadFavorites()
    {
        var favs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var added = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var removed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void AddEntry(string rawPath, int subsong)
        {
            var norm = NormalizeFavPathKey(rawPath, subsong);
            if (!string.IsNullOrEmpty(norm)) favs.Add(norm);
            // Cross-platform match: also register relative music tail so Windows desktop favorites match Linux NAS /music paths!
            foreach (var tail in ExtractRelativeMusicTails(rawPath.Replace('\\', '/')))
            {
                var relKey = subsong > 0 ? $"rel:{tail.ToLowerInvariant()}|subsong:{subsong}" : $"rel:{tail.ToLowerInvariant()}";
                favs.Add(relKey);
            }
        }

        if (!string.IsNullOrEmpty(ProfileDir))
        {
            var cfgDb = Path.Combine(ProfileDir, "config.sqlite");
            if (File.Exists(cfgDb))
            {
                try
                {
                    using var db = new NativeSqlite(cfgDb);
                    db.Query("SELECT value FROM configStrings WHERE name = 'foo_ui_webview2.portable_config'", row =>
                    {
                        var json = row.GetString(0);
                        if (string.IsNullOrEmpty(json)) return;
                        using var doc = JsonDocument.Parse(json);
                        if (!doc.RootElement.TryGetProperty("glasscanvas.favorites.v1", out var favEl)) return;

                        if (favEl.ValueKind == JsonValueKind.Array)
                        {
                            foreach (var it in favEl.EnumerateArray())
                            {
                                if (it.ValueKind == JsonValueKind.String)
                                    ParseDesktopFavKeyInto(it.GetString()!, AddEntry);
                                else if (it.ValueKind == JsonValueKind.Object)
                                {
                                    string p = it.TryGetProperty("path", out var pEl) && pEl.ValueKind == JsonValueKind.String ? (pEl.GetString() ?? "") : "";
                                    int sub = it.TryGetProperty("subsong", out var sEl) && sEl.ValueKind == JsonValueKind.Number ? sEl.GetInt32() : 0;
                                    if (!string.IsNullOrWhiteSpace(p)) AddEntry(p, sub);
                                    else if (it.TryGetProperty("key", out var kEl) && kEl.ValueKind == JsonValueKind.String)
                                        ParseDesktopFavKeyInto(kEl.GetString()!, AddEntry);
                                }
                            }
                        }
                        else if (favEl.ValueKind == JsonValueKind.Object)
                        {
                            foreach (var prop in favEl.EnumerateObject())
                                ParseDesktopFavKeyInto(prop.Name, AddEntry);
                        }
                    });
                }
                catch (Exception ex)
                {
                    Console.WriteLine($"[FoominiCast] Warning reading desktop favorites: {ex.Message}");
                }
            }
        }

        var castFavFile = Path.Combine(DataDir, ".foomini-cast-favorites.json");
        if (File.Exists(castFavFile))
        {
            try
            {
                var rawText = File.ReadAllText(castFavFile, Encoding.UTF8).Trim();
                if (rawText.StartsWith("{"))
                {
                    var delta = JsonSerializer.Deserialize<CastFavoritesDelta>(rawText);
                    if (delta != null)
                    {
                        foreach (var s in delta.Added) { var k = NormalizeFavKey(s); added.Add(k); favs.Add(k); }
                        foreach (var s in delta.Removed) { var k = NormalizeFavKey(s); removed.Add(k); favs.Remove(k); }
                    }
                }
                else if (rawText.StartsWith("["))
                {
                    var list = JsonSerializer.Deserialize<List<string>>(rawText);
                    if (list != null)
                        foreach (var s in list) { var k = NormalizeFavKey(s); added.Add(k); favs.Add(k); }
                }
            }
            catch { }
        }

        _castAddedFavs = added;
        _castRemovedFavs = removed;
        return favs;
    }

    private static void ParseDesktopFavKeyInto(string rawKey, Action<string, int> onEntry)
    {
        var s = (rawKey ?? "").Trim();
        if (s.StartsWith("path::", StringComparison.OrdinalIgnoreCase)) s = s[6..];
        if (s.StartsWith("meta::", StringComparison.OrdinalIgnoreCase)) return;
        int sub = 0;
        var hashIdx = s.LastIndexOf('#');
        if (hashIdx > 0 && int.TryParse(s[(hashIdx + 1)..], out var parsedHashSub))
        {
            sub = parsedHashSub;
            s = s[..hashIdx];
        }
        else
        {
            var m = Regex.Match(s, @"\|subsong:(\d+)$", RegexOptions.IgnoreCase);
            if (m.Success)
            {
                sub = int.Parse(m.Groups[1].Value);
                s = s[..m.Index];
            }
        }
        onEntry(s, sub);
    }

    private void SaveCastFavoritesDelta()
    {
        try
        {
            var castFavFile = Path.Combine(DataDir, ".foomini-cast-favorites.json");
            var delta = new CastFavoritesDelta
            {
                Added = _castAddedFavs.OrderBy(x => x).ToList(),
                Removed = _castRemovedFavs.OrderBy(x => x).ToList(),
            };
            File.WriteAllText(castFavFile, JsonSerializer.Serialize(delta), Encoding.UTF8);
        }
        catch { }
    }

    public static string NormalizeFavPathKey(string rawPath, int subsong)
    {
        var s = (rawPath ?? "").Trim().Replace('\\', '/').ToLowerInvariant();
        if (s.StartsWith("file:///")) s = s[8..];
        else if (s.StartsWith("file://")) s = s[7..];
        s = Regex.Replace(s, @"\|subsong:\d+$", "", RegexOptions.IgnoreCase);
        return subsong > 0 ? $"{s}|subsong:{subsong}" : s;
    }

    public static string NormalizeFavKey(string raw)
    {
        var s = (raw ?? "").Trim();
        if (s.StartsWith("rel:", StringComparison.OrdinalIgnoreCase)) return s.ToLowerInvariant();
        if (s.StartsWith("path::", StringComparison.OrdinalIgnoreCase)) s = s[6..];
        int sub = 0;
        var hashIdx = s.LastIndexOf('#');
        if (hashIdx > 0 && int.TryParse(s[(hashIdx + 1)..], out var hSub)) { sub = hSub; s = s[..hashIdx]; }
        else
        {
            var m = Regex.Match(s, @"\|subsong:(\d+)$", RegexOptions.IgnoreCase);
            if (m.Success) { sub = int.Parse(m.Groups[1].Value); s = s[..m.Index]; }
        }
        return NormalizeFavPathKey(s, sub);
    }

    public string GetTrackFavKey(TrackItem t) => NormalizeFavPathKey(t.FsPath, t.Subsong);

    private IEnumerable<string> GetTrackAllFavKeys(TrackItem t)
    {
        yield return GetTrackFavKey(t);
        if (!t.IsCue && t.Subsong <= 1)
        {
            yield return NormalizeFavPathKey(t.FsPath, 0);
            yield return NormalizeFavPathKey(t.FsPath, 1);
        }
        foreach (var tail in ExtractRelativeMusicTails(t.FsPath.Replace('\\', '/')))
        {
            var tl = tail.ToLowerInvariant();
            yield return t.Subsong > 0 ? $"rel:{tl}|subsong:{t.Subsong}" : $"rel:{tl}";
            if (!t.IsCue && t.Subsong <= 1)
            {
                yield return $"rel:{tl}";
                yield return $"rel:{tl}|subsong:1";
            }
        }
    }

    public bool IsFavorite(TrackItem t)
    {
        lock (_lock)
        {
            foreach (var k in GetTrackAllFavKeys(t))
                if (_favorites.Contains(k)) return true;
            return false;
        }
    }

    public bool ToggleFavorite(string trackId)
    {
        lock (_lock)
        {
            if (!_tracksById.TryGetValue(trackId, out var t)) return false;
            var key = GetTrackFavKey(t);
            bool nowFav = !IsFavorite(t);
            if (nowFav)
            {
                _favorites.Add(key);
                _castAddedFavs.Add(key);
                foreach (var k in GetTrackAllFavKeys(t)) _castRemovedFavs.Remove(k);
            }
            else
            {
                foreach (var k in GetTrackAllFavKeys(t))
                {
                    _favorites.Remove(k);
                    _castAddedFavs.Remove(k);
                    _castRemovedFavs.Add(k);
                }
            }
            SaveCastFavoritesDelta();
            return nowFav;
        }
    }

    private sealed class LyricsMetaOverlay
    {
        public Dictionary<string, bool> Instrumental { get; set; } = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, bool> PreferExternal { get; set; } = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, double> Offsets { get; set; } = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, ManualChorusRecord> ManualChorus { get; set; } = new(StringComparer.OrdinalIgnoreCase);
    }

    private sealed class DesktopLyricsMetaBundle
    {
        public HashSet<string> Instrumental = new(StringComparer.OrdinalIgnoreCase);
        public HashSet<string> PreferExternal = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, double> Offsets = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, ManualChorusRecord> ManualChorus = new(StringComparer.OrdinalIgnoreCase);
        public LyricsMetaOverlay Overlay = new();
    }

    private IEnumerable<string> BuildCrossPlatformKeys(string rawPath, int subsong, bool includeLeaf)
    {
        var norm = NormalizeFavPathKey(rawPath, subsong);
        if (!string.IsNullOrEmpty(norm)) yield return norm;

        var slashPath = (rawPath ?? "").Trim().Replace('\\', '/');
        if (slashPath.StartsWith("file:///", StringComparison.OrdinalIgnoreCase)) slashPath = slashPath[8..];
        else if (slashPath.StartsWith("file://", StringComparison.OrdinalIgnoreCase)) slashPath = slashPath[7..];
        slashPath = Regex.Replace(slashPath, @"\|subsong:\d+$", "", RegexOptions.IgnoreCase);

        foreach (var tail in ExtractRelativeMusicTails(slashPath))
        {
            var tl = tail.ToLowerInvariant();
            yield return subsong > 0 ? $"rel:{tl}|subsong:{subsong}" : $"rel:{tl}";
        }

        // Also map through Options.PathMaps in both directions so Windows keys match Linux paths reliably!
        foreach (var (fromRaw, toRaw) in Options.PathMaps)
        {
            var fromNorm = fromRaw.Trim().Replace('\\', '/').TrimEnd('/');
            var toNorm = toRaw.Trim().Replace('\\', '/').TrimEnd('/');
            if (!string.IsNullOrEmpty(fromNorm) && slashPath.StartsWith(fromNorm + "/", StringComparison.OrdinalIgnoreCase))
            {
                var tail = slashPath[(fromNorm.Length + 1)..].ToLowerInvariant();
                yield return subsong > 0 ? $"rel:{tail}|subsong:{subsong}" : $"rel:{tail}";
            }
            if (!string.IsNullOrEmpty(toNorm) && slashPath.StartsWith(toNorm + "/", StringComparison.OrdinalIgnoreCase))
            {
                var tail = slashPath[(toNorm.Length + 1)..].ToLowerInvariant();
                yield return subsong > 0 ? $"rel:{tail}|subsong:{subsong}" : $"rel:{tail}";
            }
        }

        if (includeLeaf)
        {
            var leaf = BuildParentFileKey(slashPath);
            if (!string.IsNullOrEmpty(leaf))
                yield return subsong > 0 ? $"leaf:{leaf}|subsong:{subsong}" : $"leaf:{leaf}";
        }
    }

    private IEnumerable<string> GetTrackLookupKeys(TrackItem t, bool includeLeaf)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        IEnumerable<int> subVariants = (!t.HasTrackSlice && t.Subsong <= 1)
            ? new[] { t.Subsong, 0, 1 }
            : new[] { t.Subsong };

        foreach (var sub in subVariants.Distinct())
        {
            foreach (var k in BuildCrossPlatformKeys(t.FsPath, sub, includeLeaf))
                if (seen.Add(k)) yield return k;
            if (!string.IsNullOrEmpty(t.DesktopSourcePath))
            {
                foreach (var k in BuildCrossPlatformKeys(t.DesktopSourcePath, sub, includeLeaf))
                    if (seen.Add(k)) yield return k;
            }
        }
    }

    private DesktopLyricsMetaBundle LoadDesktopLyricsMeta()
    {
        var bundle = new DesktopLyricsMetaBundle();

        void RegisterSet(HashSet<string> target, string rawKey)
        {
            ParseDesktopFavKeyInto(rawKey, (p, sub) =>
            {
                foreach (var k in BuildCrossPlatformKeys(p, sub, includeLeaf: true))
                    target.Add(k);
            });
        }

        void RegisterOffset(string rawKey, double val)
        {
            if (!double.IsFinite(val)) return;
            double rounded = Math.Round(Math.Clamp(val, -30.0, 30.0) * 10.0) / 10.0;
            ParseDesktopFavKeyInto(rawKey, (p, sub) =>
            {
                foreach (var k in BuildCrossPlatformKeys(p, sub, includeLeaf: true))
                    bundle.Offsets[k] = rounded;
            });
        }

        void RegisterChorus(string rawKey, ManualChorusRecord rec)
        {
            if (string.IsNullOrEmpty(rec.Sig) || rec.Overrides.Count == 0) return;
            ParseDesktopFavKeyInto(rawKey, (p, sub) =>
            {
                foreach (var k in BuildCrossPlatformKeys(p, sub, includeLeaf: true))
                    bundle.ManualChorus[k] = rec;
            });
        }

        if (!string.IsNullOrEmpty(ProfileDir))
        {
            var cfgDb = Path.Combine(ProfileDir, "config.sqlite");
            if (File.Exists(cfgDb))
            {
                try
                {
                    using var db = new NativeSqlite(cfgDb);
                    db.Query("SELECT value FROM configStrings WHERE name = 'foo_ui_webview2.portable_config'", row =>
                    {
                        var json = row.GetString(0);
                        if (string.IsNullOrEmpty(json)) return;
                        using var doc = JsonDocument.Parse(json);
                        var root = doc.RootElement;

                        if (root.TryGetProperty("glasscanvas.instrumental.v1", out var instEl) && instEl.ValueKind == JsonValueKind.Array)
                        {
                            foreach (var it in instEl.EnumerateArray())
                                if (it.ValueKind == JsonValueKind.String) RegisterSet(bundle.Instrumental, it.GetString()!);
                        }
                        if (root.TryGetProperty("glasscanvas.preferExternalLyrics.v1", out var prefEl) && prefEl.ValueKind == JsonValueKind.Array)
                        {
                            foreach (var it in prefEl.EnumerateArray())
                                if (it.ValueKind == JsonValueKind.String) RegisterSet(bundle.PreferExternal, it.GetString()!);
                        }
                        if (root.TryGetProperty("glasscanvas.lyricOffsets.v1", out var offEl) && offEl.ValueKind == JsonValueKind.Object)
                        {
                            foreach (var prop in offEl.EnumerateObject())
                                if (prop.Value.ValueKind == JsonValueKind.Number) RegisterOffset(prop.Name, prop.Value.GetDouble());
                        }
                        if (root.TryGetProperty("glasscanvas.manualChorus.v1", out var chEl) && chEl.ValueKind == JsonValueKind.Object)
                        {
                            foreach (var prop in chEl.EnumerateObject())
                            {
                                if (prop.Value.ValueKind != JsonValueKind.Object) continue;
                                var rec = new ManualChorusRecord
                                {
                                    Sig = prop.Value.TryGetProperty("sig", out var sEl) ? (sEl.GetString() ?? "") : "",
                                    UpdatedAt = prop.Value.TryGetProperty("updatedAt", out var uEl) && uEl.ValueKind == JsonValueKind.Number ? uEl.GetInt64() : 0,
                                };
                                if (prop.Value.TryGetProperty("overrides", out var ovEl) && ovEl.ValueKind == JsonValueKind.Object)
                                {
                                    foreach (var ov in ovEl.EnumerateObject())
                                    {
                                        if (ov.Value.ValueKind == JsonValueKind.Number) rec.Overrides[ov.Name] = ov.Value.GetInt32() != 0 ? 1 : 0;
                                        else if (ov.Value.ValueKind == JsonValueKind.True) rec.Overrides[ov.Name] = 1;
                                        else if (ov.Value.ValueKind == JsonValueKind.False) rec.Overrides[ov.Name] = 0;
                                    }
                                }
                                RegisterChorus(prop.Name, rec);
                            }
                        }
                    });
                }
                catch (Exception ex)
                {
                    Console.WriteLine($"[FoominiCast] Warning reading desktop lyrics meta: {ex.Message}");
                }
            }
        }

        // Apply optional writable overlay (/data/.foomini-lyrics-meta.json, written only when backdoor is opened)
        var overlayPath = Path.Combine(DataDir, ".foomini-lyrics-meta.json");
        if (File.Exists(overlayPath))
        {
            try
            {
                var ov = JsonSerializer.Deserialize<LyricsMetaOverlay>(File.ReadAllText(overlayPath, Encoding.UTF8));
                if (ov != null)
                {
                    bundle.Overlay = ov;
                    foreach (var kv in ov.Instrumental)
                    {
                        if (kv.Value) bundle.Instrumental.Add(kv.Key);
                        else bundle.Instrumental.Remove(kv.Key);
                    }
                    foreach (var kv in ov.PreferExternal)
                    {
                        if (kv.Value) bundle.PreferExternal.Add(kv.Key);
                        else bundle.PreferExternal.Remove(kv.Key);
                    }
                    foreach (var kv in ov.Offsets) bundle.Offsets[kv.Key] = kv.Value;
                    foreach (var kv in ov.ManualChorus) bundle.ManualChorus[kv.Key] = kv.Value;
                }
            }
            catch { }
        }

        return bundle;
    }

    public TrackLyricMeta GetTrackLyricMeta(TrackItem t)
    {
        lock (_lock)
        {
            var meta = new TrackLyricMeta();
            // Check exact & relative keys first, then leaf fallback, and respect overlay overrides!
            var idKey = $"id:{t.Id}";
            if (_lyricsMetaOverlay.Instrumental.TryGetValue(idKey, out var ovInst))
                meta.Instrumental = ovInst;
            else
            {
                foreach (var k in GetTrackLookupKeys(t, includeLeaf: true))
                    if (_instrumentalKeys.Contains(k)) { meta.Instrumental = true; break; }
            }

            if (_lyricsMetaOverlay.PreferExternal.TryGetValue(idKey, out var ovPref))
                meta.PreferExternal = ovPref;
            else
            {
                foreach (var k in GetTrackLookupKeys(t, includeLeaf: true))
                    if (_preferExternalKeys.Contains(k)) { meta.PreferExternal = true; break; }
            }

            if (_lyricsMetaOverlay.Offsets.TryGetValue(idKey, out var ovOff))
            {
                meta.OffsetSec = ovOff;
                meta.HasOffset = true;
            }
            else
            {
                foreach (var k in GetTrackLookupKeys(t, includeLeaf: true))
                {
                    if (_lyricOffsetByKey.TryGetValue(k, out var off))
                    {
                        meta.OffsetSec = off;
                        meta.HasOffset = true;
                        break;
                    }
                }
            }

            if (_lyricsMetaOverlay.ManualChorus.TryGetValue(idKey, out var ovCh))
            {
                meta.ManualChorus = ovCh;
            }
            else
            {
                foreach (var k in GetTrackLookupKeys(t, includeLeaf: true))
                {
                    if (_manualChorusByKey.TryGetValue(k, out var ch))
                    {
                        meta.ManualChorus = ch;
                        break;
                    }
                }
            }

            return meta;
        }
    }

    public void SaveTrackLyricMetaOverlay(TrackItem t, bool? instrumental, bool? preferExternal, double? offsetSec, ManualChorusRecord? manualChorus)
    {
        lock (_lock)
        {
            var idKey = $"id:{t.Id}";
            if (instrumental.HasValue) _lyricsMetaOverlay.Instrumental[idKey] = instrumental.Value;
            if (preferExternal.HasValue) _lyricsMetaOverlay.PreferExternal[idKey] = preferExternal.Value;
            if (offsetSec.HasValue && double.IsFinite(offsetSec.Value))
                _lyricsMetaOverlay.Offsets[idKey] = Math.Round(Math.Clamp(offsetSec.Value, -30.0, 30.0) * 10.0) / 10.0;
            if (manualChorus != null) _lyricsMetaOverlay.ManualChorus[idKey] = manualChorus;

            try
            {
                var overlayPath = Path.Combine(DataDir, ".foomini-lyrics-meta.json");
                File.WriteAllText(overlayPath, JsonSerializer.Serialize(_lyricsMetaOverlay), Encoding.UTF8);
            }
            catch { }
        }
    }

    private (Dictionary<string, string> exact, Dictionary<string, string> leaf) BuildAudioCacheIndex()
    {
        var exact = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var leaf = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        // Iterate in reverse so WritableAudioCacheDir (index 0) overrides synced ProfileDir cache if both exist
        for (int i = AudioCacheDirs.Count - 1; i >= 0; i--)
        {
            var dir = AudioCacheDirs[i];
            if (!Directory.Exists(dir)) continue;
            foreach (var fp in Directory.EnumerateFiles(dir, "*.json"))
            {
                var fname = Path.GetFileNameWithoutExtension(fp);
                if (fname.StartsWith("_", StringComparison.Ordinal)) continue;
                exact[$"hash:{fname}"] = fp;

                try
                {
                    var text = File.ReadAllText(fp, Encoding.UTF8).TrimStart('\uFEFF');
                    using var doc = JsonDocument.Parse(text);
                    if (!doc.RootElement.TryGetProperty("key", out var keyEl) || keyEl.ValueKind != JsonValueKind.String)
                        continue;
                    var rawKey = keyEl.GetString() ?? "";
                    if (string.IsNullOrWhiteSpace(rawKey)) continue;

                    // Format: "file:\\D:\Music\...\song.wav|sub:0|d:718" OR plain trackId
                    var m = Regex.Match(rawKey, @"^(.*?)\|sub:(\d+)(?:\|d:\d+)?$", RegexOptions.IgnoreCase);
                    if (m.Success)
                    {
                        var rawPath = m.Groups[1].Value;
                        int sub = int.Parse(m.Groups[2].Value);
                        foreach (var k in BuildCrossPlatformKeys(rawPath, sub, includeLeaf: false))
                            exact[k] = fp;
                        var lf = BuildParentFileKey(rawPath);
                        if (!string.IsNullOrEmpty(lf))
                            leaf[sub > 0 ? $"leaf:{lf}|subsong:{sub}" : $"leaf:{lf}"] = fp;
                    }
                    else
                    {
                        exact[$"id:{rawKey.Trim()}"] = fp;
                    }
                }
                catch { }
            }
        }
        return (exact, leaf);
    }

    public string? ResolveAudioCacheFile(TrackItem t)
    {
        lock (_lock)
        {
            // 1. Direct exact hash or trackId match
            var dHash = ComputeDesktopAudioHash(t);
            if (_audioCacheByExactKey.TryGetValue($"hash:{dHash}", out var f1) && File.Exists(f1)) return f1;
            if (_audioCacheByExactKey.TryGetValue($"hash:{t.Id}", out var f2) && File.Exists(f2)) return f2;
            if (_audioCacheByExactKey.TryGetValue($"id:{t.Id}", out var f3) && File.Exists(f3)) return f3;

            // 2. Cross-platform normalized path / relative tail match (fixes Windows->Linux NAS 0% hit bug!)
            foreach (var k in GetTrackLookupKeys(t, includeLeaf: false))
                if (_audioCacheByExactKey.TryGetValue(k, out var f4) && File.Exists(f4)) return f4;

            // 3. Parent-folder + filename fallback match
            foreach (var k in GetTrackLookupKeys(t, includeLeaf: true))
                if (k.StartsWith("leaf:", StringComparison.OrdinalIgnoreCase) && _audioCacheByLeafKey.TryGetValue(k, out var f5) && File.Exists(f5))
                    return f5;

            return null;
        }
    }

    public void RegisterAudioCacheFile(TrackItem t, string jsonPath)
    {
        lock (_lock)
        {
            _audioCacheByExactKey[$"hash:{t.Id}"] = jsonPath;
            _audioCacheByExactKey[$"id:{t.Id}"] = jsonPath;
            foreach (var k in GetTrackLookupKeys(t, includeLeaf: false))
                _audioCacheByExactKey[k] = jsonPath;
            foreach (var k in GetTrackLookupKeys(t, includeLeaf: true))
                if (k.StartsWith("leaf:", StringComparison.OrdinalIgnoreCase))
                    _audioCacheByLeafKey[k] = jsonPath;
        }
    }

    private List<IndexedLyricFile> ScanIndexedLyricFiles()
    {
        var exts = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".ttml", ".yrc", ".krc", ".lrc" };
        var list = new List<IndexedLyricFile>();
        for (int i = 0; i < LyricsDirs.Count; i++)
        {
            var dir = LyricsDirs[i];
            if (!Directory.Exists(dir)) continue;
            bool isOverlay = string.Equals(dir, WritableLyricsDir, StringComparison.OrdinalIgnoreCase);
            try
            {
                foreach (var fp in Directory.EnumerateFiles(dir))
                {
                    var ext = Path.GetExtension(fp).ToLowerInvariant();
                    if (!exts.Contains(ext)) continue;
                    var bn = Path.GetFileNameWithoutExtension(fp);
                    if (bn.StartsWith(".", StringComparison.Ordinal)) continue;
                    list.Add(new IndexedLyricFile
                    {
                        FullPath = fp,
                        Ext = ext,
                        BaseName = bn,
                        NormBase = NormLyricToken(bn),
                        IsOverlay = isOverlay,
                    });
                }
            }
            catch { }
        }
        return list;
    }

    public static string NormLyricToken(string s) =>
        Regex.Replace((s ?? "").ToLowerInvariant(), @"[\s\-_~～·•/\\()（）\[\]【】「」『』.,!?'""]+", "");

    public IReadOnlyList<IndexedLyricFile> GetIndexedLyricFiles() { lock (_lock) return _indexedLyricFiles; }

    public void RefreshIndexedLyricFiles()
    {
        var scanned = ScanIndexedLyricFiles();
        lock (_lock) _indexedLyricFiles = scanned;
    }

    public List<TrackItem> GetAllTracksSnapshot() { lock (_lock) return _allTracks.ToList(); }

    public TrackItem? GetTrack(string id) { lock (_lock) return _tracksById.TryGetValue(id, out var t) ? t : null; }
    public List<PlaylistInfo> GetPlaylists() { lock (_lock) return _playlists.ToList(); }

    public List<AlbumSummary> GetAlbums(string? query)
    {
        lock (_lock)
        {
            if (string.IsNullOrWhiteSpace(query)) return _albums.ToList();
            var q = query.Trim();
            return _albums.Where(a => a.Name.Contains(q, StringComparison.OrdinalIgnoreCase) || a.Artist.Contains(q, StringComparison.OrdinalIgnoreCase)).ToList();
        }
    }

    public (List<TrackItem> items, int total) QueryTracks(string? playlistId, string? query, string? album, bool favOnly, int offset, int limit)
    {
        lock (_lock)
        {
            IEnumerable<TrackItem> src;
            if (!string.IsNullOrWhiteSpace(playlistId))
            {
                var pl = _playlists.FirstOrDefault(p => p.Id.Equals(playlistId, StringComparison.OrdinalIgnoreCase) || p.Name.Equals(playlistId, StringComparison.OrdinalIgnoreCase));
                src = pl != null
                    ? pl.TrackIds.Select(id => _tracksById.TryGetValue(id, out var t) ? t : null).OfType<TrackItem>()
                    : Enumerable.Empty<TrackItem>();
            }
            else src = _allTracks;

            if (!string.IsNullOrWhiteSpace(album))
            {
                var a = album.Trim();
                src = src.Where(t => string.Equals(string.IsNullOrWhiteSpace(t.Album) ? "未知专辑" : t.Album.Trim(), a, StringComparison.OrdinalIgnoreCase));
            }
            if (favOnly) src = src.Where(IsFavorite);
            if (!string.IsNullOrWhiteSpace(query))
            {
                var q = query.Trim();
                src = src.Where(t =>
                    t.Title.Contains(q, StringComparison.OrdinalIgnoreCase) ||
                    t.Artist.Contains(q, StringComparison.OrdinalIgnoreCase) ||
                    t.Album.Contains(q, StringComparison.OrdinalIgnoreCase));
            }

            var list = src.ToList();
            int total = list.Count;
            if (offset < 0) offset = 0;
            if (limit <= 0) limit = 200;
            return (list.Skip(offset).Take(limit).ToList(), total);
        }
    }

    public static string ComputeDesktopAudioHash(TrackItem t)
    {
        var normPath = t.RawPath.Trim().Replace('/', '\\').ToLowerInvariant();
        var durHalf = (long)Math.Round(t.Duration * 2.0);
        return Hash64Hex($"{normPath}|sub:{t.Subsong}|d:{durHalf}");
    }

    public static string ComputeTrackId(string fsPath, int subsong)
    {
        return Hash64Hex($"{fsPath.Trim().Replace('\\', '/').ToLowerInvariant()}|sub:{subsong}");
    }

    private static uint Fnv1a32(string str, uint seed)
    {
        uint h = seed;
        foreach (char c in str) { h ^= c; unchecked { h *= 0x01000193u; } }
        return h;
    }

    private static string Hash64Hex(string str)
    {
        var h1 = Fnv1a32(str, 0x811c9dc5u);
        var h2 = Fnv1a32(str + "|v2", 0x9e3779b1u);
        return h1.ToString("x8") + h2.ToString("x8");
    }

    public List<LanAdapterInfo> GetLanAdapters() => GetLanAdaptersStatic(Options.OverrideLanIp);

    public static List<LanAdapterInfo> GetLanAdaptersStatic(string? overrideIp = null)
    {
        var list = new List<LanAdapterInfo>();
        if (!string.IsNullOrWhiteSpace(overrideIp) && IPAddress.TryParse(overrideIp.Trim(), out _))
        {
            list.Add(new LanAdapterInfo { Name = "FOOMINI_LAN_IP", Description = "Configured LAN IP", Ip = overrideIp.Trim(), Score = 999, HasGateway = true });
        }

        foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (nic.OperationalStatus != OperationalStatus.Up) continue;
            if (nic.NetworkInterfaceType is NetworkInterfaceType.Loopback or NetworkInterfaceType.Tunnel) continue;

            var nameLower = (nic.Name + " " + nic.Description).ToLowerInvariant();
            bool isVirtual = nameLower.Contains("virtual") || nameLower.Contains("vmware") || nameLower.Contains("vbox")
                || nameLower.Contains("hyper-v") || nameLower.Contains("vethernet") || nameLower.Contains("wintun")
                || nameLower.Contains("clash") || nameLower.Contains("mihomo") || nameLower.Contains("radmin")
                || nameLower.Contains("tap-") || nameLower.Contains("tailscale") || nameLower.Contains("zerotier")
                || nameLower.Contains("wireguard") || nameLower.Contains("easytier") || nameLower.Contains("vpn")
                || nic.Name.StartsWith("docker", StringComparison.OrdinalIgnoreCase)
                || nic.Name.StartsWith("br-", StringComparison.OrdinalIgnoreCase)
                || nic.Name.StartsWith("veth", StringComparison.OrdinalIgnoreCase)
                || nic.Name.StartsWith("virbr", StringComparison.OrdinalIgnoreCase)
                || nic.Name.StartsWith("tun", StringComparison.OrdinalIgnoreCase)
                || nic.Name.StartsWith("utun", StringComparison.OrdinalIgnoreCase)
                || nic.Name.StartsWith("wg", StringComparison.OrdinalIgnoreCase)
                || nic.Name.StartsWith("zt", StringComparison.OrdinalIgnoreCase)
                || Regex.IsMatch(nic.Name, @"^et\d+$", RegexOptions.IgnoreCase);

            var props = nic.GetIPProperties();
            bool hasGateway = props.GatewayAddresses.Any(g => g.Address.AddressFamily == AddressFamily.InterNetwork && !g.Address.Equals(IPAddress.Any));

            foreach (var ua in props.UnicastAddresses)
            {
                if (ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                var b = ua.Address.GetAddressBytes();
                if (b[0] == 127) continue;
                if (b[0] == 169 && b[1] == 254) continue;
                if (b[0] == 198 && (b[1] == 18 || b[1] == 19)) continue;

                bool isPrivateLan = (b[0] == 192 && b[1] == 168) || b[0] == 10 || (b[0] == 172 && b[1] >= 16 && b[1] <= 31);
                int score = 0;
                if (!isVirtual) score += 100;
                if (isPrivateLan) score += 50;
                if (b[0] == 192 && b[1] == 168) score += 30;
                if (hasGateway) score += 40;
                if (nic.NetworkInterfaceType == NetworkInterfaceType.Ethernet || nic.Name.StartsWith("enp") || nic.Name.StartsWith("eth")) score += 15;
                if (nic.NetworkInterfaceType == NetworkInterfaceType.Wireless80211 || nic.Name.StartsWith("wl")) score += 10;

                var ipStr = ua.Address.ToString();
                if (list.Any(x => x.Ip == ipStr)) continue;
                list.Add(new LanAdapterInfo
                {
                    Name = nic.Name,
                    Description = nic.Description,
                    Ip = ipStr,
                    IsVirtual = isVirtual,
                    HasGateway = hasGateway,
                    Score = score,
                });
            }
        }
        return list.OrderByDescending(x => x.Score).ToList();
    }
}

public sealed class LanAdapterInfo
{
    public string Name { get; set; } = "";
    public string Description { get; set; } = "";
    public string Ip { get; set; } = "";
    public bool IsVirtual { get; set; }
    public bool HasGateway { get; set; }
    public int Score { get; set; }
}
