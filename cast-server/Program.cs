using System.Net;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.AspNetCore.HttpOverrides;
using FoominiCast;

string? GetArg(string prefix) =>
    args.FirstOrDefault(a => a.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))?[prefix.Length..];

bool ParseBoolFlag(string? raw) =>
    !string.IsNullOrWhiteSpace(raw) && (raw.Equals("1") || raw.Equals("true", StringComparison.OrdinalIgnoreCase) || raw.Equals("yes", StringComparison.OrdinalIgnoreCase));

var opts = new ServerOptions();

// Port
var portStr = GetArg("--port=") ?? Environment.GetEnvironmentVariable("FOOMINI_PORT") ?? Environment.GetEnvironmentVariable("FOOMINI_CAST_PORT");
if (int.TryParse(portStr, out var parsedPort) && parsedPort is >= 1024 and <= 65535) opts.Port = parsedPort;

// Server display name
opts.ServerName = GetArg("--name=")
    ?? Environment.GetEnvironmentVariable("FOOMINI_NAME")
    ?? $"Foomini · {Environment.MachineName}";

// Optional explicit LAN IP override (helpful in complex multi-NIC NAS setups)
opts.OverrideLanIp = GetArg("--lan-ip=") ?? Environment.GetEnvironmentVariable("FOOMINI_LAN_IP");

// Read-only security & explicit server write backdoor
opts.AllowRemoteWrite = ParseBoolFlag(GetArg("--allow-write=") ?? Environment.GetEnvironmentVariable("FOOMINI_ALLOW_WRITE"));
opts.WriteKey = (GetArg("--write-key=") ?? Environment.GetEnvironmentVariable("FOOMINI_WRITE_KEY") ?? "").Trim();
opts.AccessToken = (GetArg("--token=") ?? Environment.GetEnvironmentVariable("FOOMINI_API_TOKEN") ?? "").Trim();

// Music directories for standalone/hybrid NAS mode (semicolon or pipe separated; or default /music on Linux!)
var musicEnv = GetArg("--music=") ?? Environment.GetEnvironmentVariable("FOOMINI_MUSIC_DIRS");
if (!string.IsNullOrWhiteSpace(musicEnv))
{
    foreach (var d in musicEnv.Split(new[] { ';', '|' }, StringSplitOptions.RemoveEmptyEntries))
        if (!string.IsNullOrWhiteSpace(d)) opts.MusicDirs.Add(d.Trim());
}
else if (!RuntimeInformation.IsOSPlatform(OSPlatform.Windows) && Directory.Exists("/music"))
{
    opts.MusicDirs.Add("/music");
}

// Optional Foomini root / profile dir (for Windows PC OR synced NAS /foomini profile!)
opts.FoocolorRoot = GetArg("--root=") ?? Environment.GetEnvironmentVariable("FOOMINI_ROOT") ?? ResolveDefaultFoocolorRoot();
opts.ProfileDir = GetArg("--profile=") ?? Environment.GetEnvironmentVariable("FOOMINI_PROFILE_DIR") ?? "";
if (string.IsNullOrEmpty(opts.ProfileDir) && !RuntimeInformation.IsOSPlatform(OSPlatform.Windows))
{
    if (Directory.Exists("/foomini"))
        opts.ProfileDir = Directory.Exists("/foomini/profile") ? "/foomini/profile" : "/foomini";
    else if (Directory.Exists("/foocolor"))
        opts.ProfileDir = Directory.Exists("/foocolor/profile") ? "/foocolor/profile" : "/foocolor";
}

// Persistent writable data dir (NAS cache / index / favorites delta)
opts.DataDir = GetArg("--data=") ?? Environment.GetEnvironmentVariable("FOOMINI_DATA_DIR") ?? "";
if (string.IsNullOrEmpty(opts.DataDir) && !RuntimeInformation.IsOSPlatform(OSPlatform.Windows) && Directory.Exists("/data"))
{
    opts.DataDir = "/data";
}

// Lyrics dirs
var lyrEnv = GetArg("--lyrics=") ?? Environment.GetEnvironmentVariable("FOOMINI_LYRICS_DIR");
if (!string.IsNullOrWhiteSpace(lyrEnv))
{
    foreach (var d in lyrEnv.Split(new[] { ';', '|' }, StringSplitOptions.RemoveEmptyEntries))
        opts.LyricsDirs.Add(d.Trim());
}
else if (!RuntimeInformation.IsOSPlatform(OSPlatform.Windows) && Directory.Exists("/lyrics"))
{
    opts.LyricsDirs.Add("/lyrics");
}

// Path maps (Windows -> Linux NAS, e.g. "D:\Music=/music/main;F:\BaiduNetdiskDownloads=/music/baidu")
var mapEnv = GetArg("--path-maps=") ?? Environment.GetEnvironmentVariable("FOOMINI_PATH_MAPS");
if (!string.IsNullOrWhiteSpace(mapEnv))
{
    foreach (var entry in mapEnv.Split(new[] { ';', '|' }, StringSplitOptions.RemoveEmptyEntries))
    {
        var eq = entry.IndexOf('=');
        if (eq > 0 && eq + 1 < entry.Length)
            opts.PathMaps.Add((entry[..eq].Trim(), entry[(eq + 1)..].Trim()));
    }
}

Console.WriteLine($"[FoominiCast] Starting {opts.ServerName} v2.3.0 ({RuntimeInformation.OSDescription})");
Console.WriteLine($"[FoominiCast] ProfileDir='{opts.ProfileDir}' | MusicDirs=[{string.Join(", ", opts.MusicDirs)}] | DataDir='{opts.DataDir}'");

var builder = WebApplication.CreateBuilder(args);
builder.WebHost.UseUrls($"http://0.0.0.0:{opts.Port}");
builder.Logging.SetMinimumLevel(LogLevel.Warning);

var lib = new LibraryService(opts);
var streamer = new AudioStreamService(lib);
var assets = new MediaAssetsService(lib);
var dlna = new DlnaControllerService();

builder.Services.AddSingleton(lib);
builder.Services.AddSingleton(streamer);
builder.Services.AddSingleton(assets);
builder.Services.AddSingleton(dlna);
builder.Services.AddHostedService(_ => new LanDiscoveryService(lib, opts.Port));
builder.Services.AddCors(o => o.AddDefaultPolicy(policy => policy.AllowAnyOrigin().AllowAnyMethod().AllowAnyHeader()));

var app = builder.Build();

var fwdOpts = new ForwardedHeadersOptions
{
    ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto | ForwardedHeaders.XForwardedHost,
};
fwdOpts.KnownNetworks.Clear();
fwdOpts.KnownProxies.Clear();
app.UseForwardedHeaders(fwdOpts);
app.UseCors();

static bool IsLoopbackRequest(HttpContext ctx)
{
    var remoteIp = ctx.Connection.RemoteIpAddress;
    return remoteIp != null && (
        IPAddress.IsLoopback(remoteIp)
        || (remoteIp.IsIPv4MappedToIPv6 && IPAddress.IsLoopback(remoteIp.MapToIPv4()))
    );
}

static string? ExtractAccessToken(HttpContext ctx)
{
    var auth = ctx.Request.Headers.Authorization.FirstOrDefault();
    if (!string.IsNullOrWhiteSpace(auth) && auth.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
        return auth[7..].Trim();
    var hdr = ctx.Request.Headers["X-Foomini-Token"].FirstOrDefault();
    if (!string.IsNullOrWhiteSpace(hdr)) return hdr.Trim();
    var q = ctx.Request.Query["token"].FirstOrDefault();
    return string.IsNullOrWhiteSpace(q) ? null : q.Trim();
}

static string? ExtractWriteKey(HttpContext ctx)
{
    var hdr = ctx.Request.Headers["X-Foomini-Write-Key"].FirstOrDefault();
    if (!string.IsNullOrWhiteSpace(hdr)) return hdr.Trim();
    var q = ctx.Request.Query["writeKey"].FirstOrDefault();
    return string.IsNullOrWhiteSpace(q) ? null : q.Trim();
}

bool CanWriteRequest(HttpContext ctx) => lib.IsWriteAllowed(IsLoopbackRequest(ctx), ExtractWriteKey(ctx));

IResult ReadOnlyBlockedResult() => Results.Json(new
{
    ok = false,
    error = "READ_ONLY_MODE",
    message = "服务端当前为默认只读模式，未开启远端回写权限",
}, statusCode: StatusCodes.Status403Forbidden);

app.Use(async (ctx, next) =>
{
    ctx.Response.Headers["Access-Control-Allow-Private-Network"] = "true";
    var path = ctx.Request.Path.Value ?? "";
    if (path.StartsWith("/api/", StringComparison.OrdinalIgnoreCase)
        && !path.Equals("/api/ping", StringComparison.OrdinalIgnoreCase)
        && !lib.IsAccessTokenValid(IsLoopbackRequest(ctx), ExtractAccessToken(ctx)))
    {
        ctx.Response.StatusCode = StatusCodes.Status401Unauthorized;
        await ctx.Response.WriteAsJsonAsync(new { ok = false, error = "UNAUTHORIZED", message = "需要提供有效的访问令牌" });
        return;
    }
    await next();
});

string ResolvePublicBaseUrl(HttpContext ctx)
{
    var host = ctx.Request.Host.Host;
    if (!string.IsNullOrEmpty(host) && host != "localhost" && host != "127.0.0.1")
        return $"{ctx.Request.Scheme}://{ctx.Request.Host}";
    if (IsLoopbackRequest(ctx) && ctx.Request.Host.HasValue)
        return $"{ctx.Request.Scheme}://{ctx.Request.Host}";
    var bestIp = lib.GetLanAdapters().FirstOrDefault()?.Ip ?? "127.0.0.1";
    return $"http://{bestIp}:{opts.Port}";
}

string AppendTokenParam(string url, string? token)
{
    if (string.IsNullOrWhiteSpace(token) || string.IsNullOrWhiteSpace(opts.AccessToken)) return url;
    var sep = url.Contains('?') ? '&' : '?';
    return $"{url}{sep}token={Uri.EscapeDataString(token)}";
}

object ToTrackDto(TrackItem t, string baseUrl, string? token) => new
{
    id = t.Id,
    title = t.Title,
    artist = t.Artist,
    album = t.Album,
    albumArtist = t.AlbumArtist,
    trackNumber = t.TrackNumber,
    discNumber = t.DiscNumber,
    date = t.Date,
    duration = t.Duration,
    sampleRate = t.SampleRate,
    bitDepth = t.BitDepth,
    channels = t.Channels,
    bitrate = t.Bitrate,
    codec = t.Codec,
    ext = t.Ext,
    fileSize = t.FileSize,
    subsong = t.Subsong,
    isCue = t.IsCue,
    isEmbeddedCue = t.IsEmbeddedCue,
    hasTrackSlice = t.HasTrackSlice,
    isDsd = t.IsDsd,
    isHiRes = t.IsHiRes,
    favorite = lib.IsFavorite(t),
    canRawStream = AudioStreamService.CanStreamRawDirectly(t),
    coverUrl = AppendTokenParam($"{baseUrl}/api/cover/{t.Id}.jpg", token),
    streamUrl = AppendTokenParam($"{baseUrl}/api/stream/{t.Id}.{(AudioStreamService.CanStreamRawDirectly(t) ? t.Ext : "wav")}?mode=auto", token),
    wavUrl = AppendTokenParam($"{baseUrl}/api/stream/{t.Id}.wav?mode=wav", token),
    flacUrl = AppendTokenParam($"{baseUrl}/api/stream/{t.Id}.flac?mode=flac", token),
    opusUrl = AppendTokenParam($"{baseUrl}/api/stream/{t.Id}.ogg?mode=opus", token),
    dopUrl = t.IsDsd ? AppendTokenParam($"{baseUrl}/api/stream/{t.Id}.wav?mode=dop", token) : null,
};

// 0. Ultra-lightweight NAT/EasyTier keepalive ping
app.MapGet("/api/ping", () => Results.Ok(new
{
    ok = true,
    version = "2.3.0",
    ts = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
}));

// 1. Server Info, Reload, Write Backdoor & Shutdown
app.MapGet("/api/info", (HttpContext ctx) =>
{
    var adapters = lib.GetLanAdapters();
    var bestIp = adapters.FirstOrDefault()?.Ip ?? "127.0.0.1";
    var canWrite = CanWriteRequest(ctx);
    return Results.Ok(new
    {
        ok = true,
        name = opts.ServerName,
        version = "2.3.0",
        mode = lib.RunMode,
        platform = RuntimeInformation.IsOSPlatform(OSPlatform.Linux) ? "linux-nas" : "windows",
        port = opts.Port,
        lanIp = bestIp,
        lanUrl = $"http://{bestIp}:{opts.Port}",
        adapters,
        foocolorRoot = lib.FoocolorRoot,
        musicDirs = opts.MusicDirs,
        trackCount = lib.TrackCount,
        playlistCount = lib.PlaylistCount,
        albumCount = lib.AlbumCount,
        favoriteCount = lib.FavoriteCount,
        cachedWaveformCount = lib.CachedWaveformCount,
        indexedLyricCount = lib.IndexedLyricCount,
        ffmpegReady = lib.FfmpegReady,
        opusReady = lib.OpusReady,
        readOnly = !canWrite,
        canWrite,
        writeBackdoorMode = lib.GetWriteBackdoorMode(),
        writeBackdoorExpiresUtc = lib.TempWriteBackdoorExpiresUtc,
        tokenRequired = !string.IsNullOrWhiteSpace(opts.AccessToken),
        dlnaDevicesCount = dlna.GetCachedDevices().Count,
        prewarm = assets.GetPrewarmStatus(),
        lastLoadedUtc = lib.LastLoadedUtc,
    });
});

app.MapPost("/api/reload", (HttpContext ctx) =>
{
    if (!CanWriteRequest(ctx)) return ReadOnlyBlockedResult();
    lib.Reload();
    return Results.Ok(new
    {
        ok = true,
        mode = lib.RunMode,
        trackCount = lib.TrackCount,
        playlistCount = lib.PlaylistCount,
        albumCount = lib.AlbumCount,
        favoriteCount = lib.FavoriteCount,
        cachedWaveformCount = lib.CachedWaveformCount,
        indexedLyricCount = lib.IndexedLyricCount,
    });
});

app.MapPost("/api/admin/write-backdoor", async (HttpContext ctx) =>
{
    bool authorized = IsLoopbackRequest(ctx)
        || (!string.IsNullOrWhiteSpace(opts.WriteKey) && lib.IsWriteAllowed(false, ExtractWriteKey(ctx)));
    if (!authorized) return ReadOnlyBlockedResult();

    bool enable = false;
    int minutes = 30;
    try
    {
        using var doc = await JsonDocument.ParseAsync(ctx.Request.Body);
        if (doc.RootElement.TryGetProperty("enable", out var eEl)) enable = eEl.ValueKind == JsonValueKind.True;
        if (doc.RootElement.TryGetProperty("minutes", out var mEl) && mEl.ValueKind == JsonValueKind.Number) minutes = mEl.GetInt32();
    }
    catch { }

    lib.SetTempWriteBackdoor(enable, minutes);
    return Results.Ok(new
    {
        ok = true,
        writeBackdoorMode = lib.GetWriteBackdoorMode(),
        writeBackdoorExpiresUtc = lib.TempWriteBackdoorExpiresUtc,
    });
});

app.MapPost("/api/shutdown", (HttpContext ctx, IHostApplicationLifetime lifetime) =>
{
    if (!IsLoopbackRequest(ctx))
        return Results.StatusCode(StatusCodes.Status403Forbidden);

    _ = Task.Run(async () =>
    {
        await Task.Delay(120);
        lifetime.StopApplication();
    });
    return Results.Ok(new { ok = true, stopping = true });
});

// 2. Playlists, Albums, Tracks & Favorites
app.MapGet("/api/playlists", (HttpContext ctx) =>
{
    var baseUrl = ResolvePublicBaseUrl(ctx);
    var tok = ExtractAccessToken(ctx);
    var pls = lib.GetPlaylists().Select(p => new
    {
        id = p.Id,
        name = p.Name,
        trackCount = p.TrackIds.Count,
        coverUrl = string.IsNullOrEmpty(p.CoverTrackId) ? "" : AppendTokenParam($"{baseUrl}/api/cover/{p.CoverTrackId}.jpg", tok),
    });
    return Results.Ok(new { ok = true, playlists = pls });
});

app.MapGet("/api/playlists/{id}/tracks", (HttpContext ctx, string id, string? q, string? favOnly, int? offset, int? limit) =>
{
    var baseUrl = ResolvePublicBaseUrl(ctx);
    var tok = ExtractAccessToken(ctx);
    var (items, total) = lib.QueryTracks(id, q, null, ParseBoolFlag(favOnly), offset ?? 0, limit ?? 5000);
    return Results.Ok(new { ok = true, total, offset = offset ?? 0, tracks = items.Select(t => ToTrackDto(t, baseUrl, tok)) });
});

app.MapGet("/api/tracks", (HttpContext ctx, string? q, string? album, string? favOnly, int? offset, int? limit) =>
{
    var baseUrl = ResolvePublicBaseUrl(ctx);
    var tok = ExtractAccessToken(ctx);
    var (items, total) = lib.QueryTracks(null, q, album, ParseBoolFlag(favOnly), offset ?? 0, limit ?? 500);
    return Results.Ok(new { ok = true, total, offset = offset ?? 0, tracks = items.Select(t => ToTrackDto(t, baseUrl, tok)) });
});

app.MapGet("/api/tracks/{id}", (HttpContext ctx, string id) =>
{
    var t = lib.GetTrack(id);
    if (t == null) return Results.NotFound(new { ok = false, error = "TRACK_NOT_FOUND" });
    return Results.Ok(new { ok = true, track = ToTrackDto(t, ResolvePublicBaseUrl(ctx), ExtractAccessToken(ctx)) });
});

app.MapGet("/api/albums", (HttpContext ctx, string? q) =>
{
    var baseUrl = ResolvePublicBaseUrl(ctx);
    var tok = ExtractAccessToken(ctx);
    var albums = lib.GetAlbums(q).Select(a => new
    {
        name = a.Name,
        artist = a.Artist,
        trackCount = a.TrackCount,
        isHiRes = a.IsHiRes,
        isDsd = a.IsDsd,
        coverUrl = string.IsNullOrEmpty(a.CoverTrackId) ? "" : AppendTokenParam($"{baseUrl}/api/cover/{a.CoverTrackId}.jpg", tok),
    });
    return Results.Ok(new { ok = true, albums });
});

app.MapPost("/api/favorites/toggle", async (HttpContext ctx) =>
{
    if (!CanWriteRequest(ctx)) return ReadOnlyBlockedResult();
    using var doc = await JsonDocument.ParseAsync(ctx.Request.Body);
    var id = doc.RootElement.TryGetProperty("trackId", out var el) ? el.GetString() : null;
    if (string.IsNullOrEmpty(id)) return Results.BadRequest(new { ok = false, error = "MISSING_TRACK_ID" });
    bool fav = lib.ToggleFavorite(id);
    return Results.Ok(new { ok = true, trackId = id, favorite = fav, count = lib.FavoriteCount });
});

// 3. Cover, Lyrics (with embedded + desktop offsets/instrumental/manualChorus) & 480-pt Waveform + Spec
app.MapGet("/api/cover/{idAndExt}", (string idAndExt) =>
{
    var id = Path.GetFileNameWithoutExtension(idAndExt);
    var t = lib.GetTrack(id);
    if (t == null) return Results.NotFound();
    var art = assets.GetCover(t);
    if (art == null) return Results.NotFound();
    return Results.File(art.Value.data, art.Value.mime, enableRangeProcessing: true);
});

app.MapGet("/api/lyrics/{id}", (string id) =>
{
    var t = lib.GetTrack(id);
    if (t == null) return Results.NotFound(new { found = false });
    return Results.Ok(assets.GetLyrics(t));
});

app.MapPost("/api/lyrics/{id}", async (HttpContext ctx, string id) =>
{
    if (!CanWriteRequest(ctx)) return ReadOnlyBlockedResult();
    var t = lib.GetTrack(id);
    if (t == null) return Results.NotFound(new { ok = false, error = "TRACK_NOT_FOUND" });
    using var doc = await JsonDocument.ParseAsync(ctx.Request.Body);
    var text = doc.RootElement.TryGetProperty("text", out var tEl) ? (tEl.GetString() ?? "") : "";
    var format = doc.RootElement.TryGetProperty("format", out var fEl) ? fEl.GetString() : "lrc";
    bool ok = assets.SaveOverlayLyrics(t, text, format);
    if (ok) lib.SaveTrackLyricMetaOverlay(t, instrumental: false, preferExternal: true, offsetSec: null, manualChorus: null);
    return Results.Ok(new { ok });
});

app.MapPost("/api/lyrics/{id}/meta", async (HttpContext ctx, string id) =>
{
    if (!CanWriteRequest(ctx)) return ReadOnlyBlockedResult();
    var t = lib.GetTrack(id);
    if (t == null) return Results.NotFound(new { ok = false, error = "TRACK_NOT_FOUND" });
    using var doc = await JsonDocument.ParseAsync(ctx.Request.Body);
    var r = doc.RootElement;
    bool? inst = r.TryGetProperty("instrumental", out var iEl) && (iEl.ValueKind is JsonValueKind.True or JsonValueKind.False) ? iEl.GetBoolean() : null;
    bool? pref = r.TryGetProperty("preferExternal", out var pEl) && (pEl.ValueKind is JsonValueKind.True or JsonValueKind.False) ? pEl.GetBoolean() : null;
    double? off = r.TryGetProperty("offsetSec", out var oEl) && oEl.ValueKind == JsonValueKind.Number ? oEl.GetDouble() : null;
    ManualChorusRecord? ch = null;
    if (r.TryGetProperty("manualChorus", out var cEl) && cEl.ValueKind == JsonValueKind.Object)
    {
        ch = new ManualChorusRecord
        {
            Sig = cEl.TryGetProperty("sig", out var sEl) ? (sEl.GetString() ?? "") : "",
            UpdatedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
        };
        if (cEl.TryGetProperty("overrides", out var ovEl) && ovEl.ValueKind == JsonValueKind.Object)
        {
            foreach (var p in ovEl.EnumerateObject())
                if (p.Value.ValueKind == JsonValueKind.Number) ch.Overrides[p.Name] = p.Value.GetInt32() != 0 ? 1 : 0;
        }
    }
    lib.SaveTrackLyricMetaOverlay(t, inst, pref, off, ch);
    return Results.Ok(new { ok = true });
});

app.MapGet("/api/waveform/{id}", async (string id, string? includeSpec, CancellationToken ct) =>
{
    var t = lib.GetTrack(id);
    if (t == null) return Results.NotFound(new { found = false });
    return Results.Ok(await assets.GetWaveformAsync(t, ct, ParseBoolFlag(includeSpec)));
});

app.MapGet("/api/waveform/prewarm/status", () => Results.Ok(new { ok = true, prewarm = assets.GetPrewarmStatus() }));

app.MapPost("/api/waveform/prewarm", (HttpContext ctx, string? stop) =>
{
    if (!CanWriteRequest(ctx)) return ReadOnlyBlockedResult();
    return Results.Ok(new { ok = true, prewarm = assets.StartWaveformPrewarm(ParseBoolFlag(stop)) });
});

// 4. Bit-Perfect / Lossless / Remote Opus Audio Streaming
app.MapMethods("/api/stream/{idAndExt}", new[] { "GET", "HEAD" }, async (
    HttpContext ctx,
    string idAndExt,
    string? mode,
    int? maxSr,
    int? bits,
    int? bitrate,
    CancellationToken ct) =>
{
    var id = Path.GetFileNameWithoutExtension(idAndExt);
    var urlExt = Path.GetExtension(idAndExt).TrimStart('.').ToLowerInvariant();
    var t = lib.GetTrack(id);
    if (t == null) return Results.NotFound("Track not found");

    var effectiveMode = !string.IsNullOrEmpty(mode) ? mode
        : (urlExt is "ogg" or "opus" && !t.Ext.Equals(urlExt, StringComparison.OrdinalIgnoreCase) ? "opus"
            : (urlExt == "flac" && !t.Ext.Equals("flac", StringComparison.OrdinalIgnoreCase) ? "flac"
                : (urlExt == "wav" && !AudioStreamService.CanStreamRawDirectly(t) ? "wav" : "auto")));

    var prepared = await streamer.PrepareStreamFileAsync(t, effectiveMode, maxSr ?? 0, bits ?? 0, ct, bitrate ?? 256);
    if (prepared == null || !File.Exists(prepared.Value.filePath))
        return Results.StatusCode(502);

    var (filePath, mime, ext) = prepared.Value;
    ctx.Response.Headers["transferMode.dlna.org"] = "Streaming";
    ctx.Response.Headers["contentFeatures.dlna.org"] = AudioStreamService.GetDlnaProfileHeader(ext);
    ctx.Response.Headers["Accept-Ranges"] = "bytes";
    ctx.Response.Headers["X-Foomini-Codec"] = t.Codec;
    ctx.Response.Headers["X-Foomini-SampleRate"] = t.SampleRate.ToString();
    ctx.Response.Headers["X-Foomini-BitDepth"] = t.BitDepth.ToString();

    return Results.File(filePath, mime, enableRangeProcessing: true);
});

// 5. UPnP / DLNA Control Point
app.MapGet("/api/dlna/devices", async (string? refresh, CancellationToken ct) =>
{
    var bestIp = lib.GetLanAdapters().FirstOrDefault()?.Ip;
    var devs = ParseBoolFlag(refresh) || dlna.GetCachedDevices().Count == 0
        ? await dlna.DiscoverAsync(bestIp, 2200, ct)
        : dlna.GetCachedDevices();
    return Results.Ok(new { ok = true, devices = devs });
});

app.MapPost("/api/dlna/devices/manual", async (HttpContext ctx, CancellationToken ct) =>
{
    if (!CanWriteRequest(ctx)) return ReadOnlyBlockedResult();
    using var doc = await JsonDocument.ParseAsync(ctx.Request.Body, cancellationToken: ct);
    var url = doc.RootElement.TryGetProperty("location", out var el) ? el.GetString() : null;
    if (string.IsNullOrWhiteSpace(url)) return Results.BadRequest(new { ok = false, error = "MISSING_LOCATION" });
    var dev = await dlna.ProbeDeviceDescriptionAsync(url.Trim(), ct);
    if (dev == null) return Results.NotFound(new { ok = false, error = "DEVICE_PROBE_FAILED" });
    return Results.Ok(new { ok = true, device = dev });
});

app.MapPost("/api/dlna/play", async (HttpContext ctx, CancellationToken ct) =>
{
    using var doc = await JsonDocument.ParseAsync(ctx.Request.Body, cancellationToken: ct);
    var devId = doc.RootElement.TryGetProperty("deviceId", out var dEl) ? dEl.GetString() : null;
    var trackId = doc.RootElement.TryGetProperty("trackId", out var tEl) ? tEl.GetString() : null;
    var mode = doc.RootElement.TryGetProperty("mode", out var mEl) ? mEl.GetString() : "auto";
    if (string.IsNullOrEmpty(devId) || string.IsNullOrEmpty(trackId))
        return Results.BadRequest(new { ok = false, error = "MISSING_PARAMS" });
    var dev = dlna.GetDevice(devId);
    var tr = lib.GetTrack(trackId);
    if (dev == null || tr == null) return Results.NotFound(new { ok = false, error = "NOT_FOUND" });
    var bestIp = lib.GetLanAdapters().FirstOrDefault()?.Ip ?? "127.0.0.1";
    await dlna.PlayTrackAsync(dev, tr, $"http://{bestIp}:{opts.Port}", mode, ct);
    return Results.Ok(new { ok = true });
});

app.MapPost("/api/dlna/control", async (HttpContext ctx, CancellationToken ct) =>
{
    using var doc = await JsonDocument.ParseAsync(ctx.Request.Body, cancellationToken: ct);
    var devId = doc.RootElement.TryGetProperty("deviceId", out var dEl) ? dEl.GetString() : null;
    var action = doc.RootElement.TryGetProperty("action", out var aEl) ? aEl.GetString() : null;
    var val = doc.RootElement.TryGetProperty("value", out var vEl) && vEl.ValueKind == JsonValueKind.Number ? vEl.GetDouble() : 0;
    if (string.IsNullOrEmpty(devId) || string.IsNullOrEmpty(action)) return Results.BadRequest(new { ok = false });
    var dev = dlna.GetDevice(devId);
    if (dev == null) return Results.NotFound(new { ok = false });
    await dlna.ControlAsync(dev, action, val, ct);
    return Results.Ok(new { ok = true });
});

app.MapGet("/api/dlna/status", async (string deviceId, CancellationToken ct) =>
{
    var dev = dlna.GetDevice(deviceId);
    if (dev == null) return Results.NotFound(new { ok = false });
    return Results.Ok(await dlna.GetStatusAsync(dev, ct));
});

// 6. Clean NAS Web Dashboard at / and /admin
const string DashboardHtml = """
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Foomini Cast · NAS 网播控制台</title>
<style>
:root{color-scheme:dark;--bg:#090c12;--card:rgba(24,30,44,.75);--bd:rgba(255,255,255,.11);--ac:#70b8ff;--tx:#eef4ff;--sub:rgba(215,226,245,.66)}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:system-ui,-apple-system,"PingFang SC","Noto Sans CJK SC",sans-serif;background:radial-gradient(circle at 20% 0%,#152238,var(--bg) 60%);color:var(--tx);min-height:100vh;padding:28px 18px}
.wrap{max-width:820px;margin:0 auto;display:flex;flex-direction:column;gap:16px}
.hero{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.hero h1{font-size:22px;display:flex;align-items:center;gap:10px}
.dot{width:10px;height:10px;border-radius:50%;background:#4ce396;box-shadow:0 0 12px #4ce396}
.card{background:var(--card);backdrop-filter:blur(18px);border:1px solid var(--bd);border-radius:18px;padding:18px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(125px,1fr));gap:10px;margin-top:12px}
.stat{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.07);border-radius:12px;padding:12px}
.stat b{display:block;font-size:21px;margin-top:4px;color:var(--ac)}
.stat span{font-size:12px;color:var(--sub)}
.row{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;align-items:center}
button{background:rgba(112,184,255,.22);border:1px solid rgba(112,184,255,.5);color:#fff;padding:8px 14px;border-radius:10px;font-weight:600;cursor:pointer}
button:hover{background:rgba(112,184,255,.35)}
button.sub{background:rgba(255,255,255,.07);border-color:var(--bd)}
button.warn{background:rgba(255,176,66,.18);border-color:rgba(255,176,66,.5)}
input{background:rgba(0,0,0,.32);border:1px solid var(--bd);color:#fff;padding:8px 10px;border-radius:9px;font-size:13px}
code{background:rgba(0,0,0,.35);padding:3px 8px;border-radius:6px;font-size:13px}
.pill{display:inline-block;padding:3px 9px;border-radius:99px;font-size:12px;font-weight:600;background:rgba(76,227,150,.18);color:#8af2ba;border:1px solid rgba(76,227,150,.4)}
.pill.ro{background:rgba(112,184,255,.18);color:#a6d3ff;border-color:rgba(112,184,255,.45)}
.pill.open{background:rgba(255,176,66,.22);color:#ffd28e;border-color:rgba(255,176,66,.5)}
.dev{display:flex;justify-content:space-between;align-items:center;padding:10px 12px;border-radius:11px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.07);margin-top:8px}
.muted{color:var(--sub);font-size:13px;line-height:1.6}
</style></head><body>
<div class="wrap">
  <div class="hero">
    <h1><span class="dot"></span><span id="srv-name">Foomini Cast</span></h1>
    <div class="row" style="margin:0"><button id="btn-rescan">重新扫描曲库</button><button class="sub" id="btn-prewarm">后台预热波形</button><button class="sub" id="btn-scan-dlna">扫描 DLNA</button></div>
  </div>
  <div class="card">
    <div class="muted">局域网地址：<code id="lan-url">加载中…</code> · 模式：<code id="run-mode">-</code> · 权限：<span id="perm-pill" class="pill ro">只读保护</span></div>
    <div class="grid">
      <div class="stat"><span>曲目总数</span><b id="st-tracks">-</b></div>
      <div class="stat"><span>歌单数量</span><b id="st-pl">-</b></div>
      <div class="stat"><span>红心收藏</span><b id="st-fav">-</b></div>
      <div class="stat"><span>已缓存波形</span><b id="st-wf">-</b></div>
      <div class="stat"><span>已索引歌词</span><b id="st-lyr">-</b></div>
    </div>
    <div id="prewarm-msg" class="muted" style="margin-top:10px"></div>
  </div>
  <div class="card">
    <h3 style="font-size:15px">只读权限与临时回写后门</h3>
    <div class="muted" style="margin-top:6px">默认情况下，手机端与异地电脑端均为<b>严格只读</b>（所有回写接口返回 403）。仅在服务端本机或持有 <code>FOOMINI_WRITE_KEY</code> 时可主动开启临时写入窗口。</div>
    <div class="row">
      <input id="inp-wkey" type="password" placeholder="可选：输入 Write-Key（本机回环可留空）" style="min-width:250px">
      <button class="warn" id="btn-open-door">临时开放写入 30 分钟</button>
      <button class="sub" id="btn-close-door">立即关闭恢复只读</button>
    </div>
  </div>
  <div class="card">
    <h3 style="font-size:15px">局域网 DLNA / UPnP 渲染器</h3>
    <div id="dlna-box" class="muted" style="margin-top:8px">点击上方「扫描 DLNA」探测局域网设备</div>
  </div>
</div>
<script>
function wHeaders(){
  const k = document.getElementById('inp-wkey').value.trim();
  return k ? {'X-Foomini-Write-Key': k, 'Content-Type': 'application/json'} : {'Content-Type': 'application/json'};
}
async function loadInfo(){
  const d = await (await fetch('/api/info', {headers: wHeaders()})).json();
  document.getElementById('srv-name').textContent = d.name + ' · v' + d.version;
  document.getElementById('lan-url').textContent = d.lanUrl;
  document.getElementById('run-mode').textContent = d.mode + ' (' + d.platform + ')';
  document.getElementById('st-tracks').textContent = d.trackCount;
  document.getElementById('st-pl').textContent = d.playlistCount;
  document.getElementById('st-fav').textContent = d.favoriteCount;
  document.getElementById('st-wf').textContent = d.cachedWaveformCount;
  document.getElementById('st-lyr').textContent = d.indexedLyricCount;
  const pp = document.getElementById('perm-pill');
  const m = d.writeBackdoorMode;
  pp.className = 'pill ' + (m === 'open' || m === 'temp' ? 'open' : 'ro');
  pp.textContent = m === 'open' ? '全开写入' : (m === 'temp' ? '临时后门已开' : (m === 'key' ? '只读（支持密钥后门）' : '默认严格只读'));
  const pw = d.prewarm || {};
  document.getElementById('prewarm-msg').textContent = pw.running
    ? `波形预热中：已命中 ${pw.cached} / 新生成 ${pw.computed} / 失败 ${pw.failed} / 共 ${pw.total}（当前：${pw.currentTrack}）`
    : (pw.total ? `上次预热：命中 ${pw.cached} / 新生成 ${pw.computed} / 跳过 ${pw.skipped} / 共 ${pw.total}` : '提示：点击「后台预热波形」可利用闲时生成全库 480 点响度曲线，异地切歌秒出波形。');
}
async function scanDlna(refresh){
  const box = document.getElementById('dlna-box');
  if(refresh) box.textContent = '正在扫描局域网 SSDP 设备…';
  const r = await (await fetch('/api/dlna/devices' + (refresh ? '?refresh=1' : ''))).json();
  const list = r.devices || [];
  if(!list.length){ box.textContent = '暂未发现 DLNA 渲染器（确认设备在同一局域网且 Docker 使用 network_mode: host）'; return; }
  box.innerHTML = list.map(x => `<div class="dev"><div><b>${x.isHiFiPriority?'★ ':''}${x.friendlyName}</b><div class="muted">${x.host} · ${[x.supportsFlac?'FLAC':'',x.supportsWav?'WAV':'',x.supportsDsd?'DSD':''].filter(Boolean).join(' / ')}</div></div></div>`).join('');
}
document.getElementById('btn-rescan').onclick = async () => {
  const b = document.getElementById('btn-rescan'); b.textContent = '扫描中…';
  const r = await fetch('/api/reload', {method:'POST', headers: wHeaders()});
  if(!r.ok) alert('只读保护：无权重载，请在本机访问或填写 Write-Key');
  await loadInfo(); b.textContent = '重新扫描曲库';
};
document.getElementById('btn-prewarm').onclick = async () => {
  const r = await fetch('/api/waveform/prewarm', {method:'POST', headers: wHeaders()});
  if(!r.ok) alert('只读保护：无权启动预热，请在本机访问或填写 Write-Key');
  await loadInfo();
};
document.getElementById('btn-open-door').onclick = async () => {
  const r = await fetch('/api/admin/write-backdoor', {method:'POST', headers: wHeaders(), body: JSON.stringify({enable:true, minutes:30})});
  if(!r.ok) alert('无权开启后门：请从本机访问或填写正确的 Write-Key');
  await loadInfo();
};
document.getElementById('btn-close-door').onclick = async () => {
  await fetch('/api/admin/write-backdoor', {method:'POST', headers: wHeaders(), body: JSON.stringify({enable:false})});
  await loadInfo();
};
document.getElementById('btn-scan-dlna').onclick = () => scanDlna(true);
loadInfo(); scanDlna(false);
setInterval(loadInfo, 5000);
</script></body></html>
""";

app.MapGet("/", () => Results.Content(DashboardHtml, "text/html"));
app.MapGet("/admin", () => Results.Content(DashboardHtml, "text/html"));

var bestAdapter = lib.GetLanAdapters().FirstOrDefault();
Console.WriteLine($"[FoominiCast] Listening on http://0.0.0.0:{opts.Port} (LAN: http://{bestAdapter?.Ip ?? "127.0.0.1"}:{opts.Port} via {bestAdapter?.Name ?? "loopback"})");
Console.WriteLine($"[FoominiCast] Security: WriteBackdoor={lib.GetWriteBackdoorMode()} | TokenRequired={!string.IsNullOrWhiteSpace(opts.AccessToken)} | OpusReady={lib.OpusReady}");
app.Run();

static string ResolveDefaultFoocolorRoot()
{
    if (!RuntimeInformation.IsOSPlatform(OSPlatform.Windows)) return "";
    var exeDir = AppContext.BaseDirectory.TrimEnd('\\', '/');
    var parent = Path.GetDirectoryName(exeDir);
    if (!string.IsNullOrEmpty(parent) && File.Exists(Path.Combine(parent, "foobar2000.exe")))
        return parent;
    if (File.Exists(@"G:\Foocolor\foobar2000.exe")) return @"G:\Foocolor";
    return "";
}
