using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Security;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;

namespace FoominiCast;

public sealed class DlnaDevice
{
    public string Id { get; set; } = "";
    public string FriendlyName { get; set; } = "";
    public string Manufacturer { get; set; } = "";
    public string ModelName { get; set; } = "";
    public string Location { get; set; } = "";
    public string Host { get; set; } = "";
    public string AvTransportUrl { get; set; } = "";
    public string RenderingControlUrl { get; set; } = "";
    public string ConnectionManagerUrl { get; set; } = "";
    public bool IsHiFiPriority { get; set; }
    public bool SupportsDsd { get; set; }
    public bool SupportsFlac { get; set; } = true;
    public bool SupportsWav { get; set; } = true;
    public string SinkProtocolInfo { get; set; } = "";
    public DateTime LastSeenUtc { get; set; } = DateTime.UtcNow;
}

/// <summary>
/// Full UPnP / DLNA MediaRenderer Control Point for PC Desktop Foomini (targets HiFiMAN EF499 & all DLNA renderers).
/// </summary>
public sealed class DlnaControllerService
{
    private readonly ConcurrentDictionary<string, DlnaDevice> _devices = new(StringComparer.OrdinalIgnoreCase);
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(5) };

    public List<DlnaDevice> GetCachedDevices() =>
        _devices.Values
            .OrderByDescending(d => d.IsHiFiPriority)
            .ThenBy(d => d.FriendlyName, StringComparer.OrdinalIgnoreCase)
            .ToList();

    public DlnaDevice? GetDevice(string id) => _devices.TryGetValue(id, out var d) ? d : null;

    public async Task<List<DlnaDevice>> DiscoverAsync(string? localLanIp, int timeoutMs = 2200, CancellationToken ct = default)
    {
        var locations = new ConcurrentDictionary<string, byte>(StringComparer.OrdinalIgnoreCase);
        var bindIp = IPAddress.TryParse(localLanIp, out var parsed) ? parsed : IPAddress.Any;

        string[] searchTargets =
        {
            "urn:schemas-upnp-org:device:MediaRenderer:1",
            "urn:schemas-upnp-org:service:AVTransport:1",
        };

        try
        {
            using var udp = new UdpClient(new IPEndPoint(bindIp, 0));
            udp.EnableBroadcast = true;
            var mcast = new IPEndPoint(IPAddress.Parse("239.255.255.250"), 1900);

            foreach (var st in searchTargets)
            {
                var req =
                    "M-SEARCH * HTTP/1.1\r\n" +
                    "HOST: 239.255.255.250:1900\r\n" +
                    "MAN: \"ssdp:discover\"\r\n" +
                    "MX: 2\r\n" +
                    $"ST: {st}\r\n" +
                    "USER-AGENT: FoominiCast/2.1 UPnP/1.1\r\n\r\n";
                var bytes = Encoding.ASCII.GetBytes(req);
                await udp.SendAsync(bytes, bytes.Length, mcast);
            }

            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(timeoutMs);

            while (!cts.IsCancellationRequested)
            {
                try
                {
                    var res = await udp.ReceiveAsync(cts.Token);
                    var text = Encoding.UTF8.GetString(res.Buffer);
                    var locMatch = Regex.Match(text, @"^LOCATION:\s*(\S+)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    if (locMatch.Success)
                        locations.TryAdd(locMatch.Groups[1].Value.Trim(), 0);
                }
                catch (OperationCanceledException) { break; }
                catch { break; }
            }
        }
        catch (Exception ex)
        {
            Console.WriteLine($"[FoominiCast] SSDP scan warning: {ex.Message}");
        }

        var tasks = locations.Keys.Select(loc => ProbeDeviceDescriptionAsync(loc, ct));
        await Task.WhenAll(tasks);
        return GetCachedDevices();
    }

    public async Task<DlnaDevice?> ProbeDeviceDescriptionAsync(string locationUrl, CancellationToken ct = default)
    {
        try
        {
            var xmlStr = await _http.GetStringAsync(locationUrl, ct);
            var doc = XDocument.Parse(xmlStr);
            XNamespace ns = doc.Root?.GetDefaultNamespace() ?? XNamespace.None;

            var deviceEl = doc.Descendants().FirstOrDefault(e => e.Name.LocalName == "device");
            if (deviceEl == null) return null;

            string GetEl(string name) => deviceEl.Elements().FirstOrDefault(e => e.Name.LocalName == name)?.Value?.Trim() ?? "";
            var friendlyName = GetEl("friendlyName");
            var manufacturer = GetEl("manufacturer");
            var modelName = GetEl("modelName");
            var udn = GetEl("UDN");

            var baseUri = new Uri(locationUrl);
            string avUrl = "", rcUrl = "", cmUrl = "";
            foreach (var svc in doc.Descendants().Where(e => e.Name.LocalName == "service"))
            {
                var st = svc.Elements().FirstOrDefault(e => e.Name.LocalName == "serviceType")?.Value?.Trim() ?? "";
                var cu = svc.Elements().FirstOrDefault(e => e.Name.LocalName == "controlURL")?.Value?.Trim() ?? "";
                if (string.IsNullOrEmpty(cu)) continue;
                var fullUrl = new Uri(baseUri, cu).ToString();
                if (st.Contains("AVTransport", StringComparison.OrdinalIgnoreCase)) avUrl = fullUrl;
                else if (st.Contains("RenderingControl", StringComparison.OrdinalIgnoreCase)) rcUrl = fullUrl;
                else if (st.Contains("ConnectionManager", StringComparison.OrdinalIgnoreCase)) cmUrl = fullUrl;
            }

            if (string.IsNullOrEmpty(avUrl)) return null;

            var combined = $"{friendlyName} {manufacturer} {modelName}".ToLowerInvariant();
            bool isHiFi = combined.Contains("ef499") || combined.Contains("ef500") || combined.Contains("ef600")
                          || combined.Contains("hifiman") || combined.Contains("serenade") || combined.Contains("wiim")
                          || combined.Contains("eversolo") || combined.Contains("matrix") || combined.Contains("fiio");

            var dev = new DlnaDevice
            {
                Id = string.IsNullOrEmpty(udn) ? locationUrl : udn,
                FriendlyName = string.IsNullOrEmpty(friendlyName) ? baseUri.Host : friendlyName,
                Manufacturer = manufacturer,
                ModelName = modelName,
                Location = locationUrl,
                Host = baseUri.Host,
                AvTransportUrl = avUrl,
                RenderingControlUrl = rcUrl,
                ConnectionManagerUrl = cmUrl,
                IsHiFiPriority = isHiFi,
                LastSeenUtc = DateTime.UtcNow,
            };

            if (!string.IsNullOrEmpty(cmUrl))
            {
                await QueryProtocolInfoAsync(dev, ct);
            }

            _devices[dev.Id] = dev;
            return dev;
        }
        catch
        {
            return null;
        }
    }

    private async Task QueryProtocolInfoAsync(DlnaDevice dev, CancellationToken ct)
    {
        try
        {
            var resp = await SendSoapAsync(dev.ConnectionManagerUrl, "urn:schemas-upnp-org:service:ConnectionManager:1", "GetProtocolInfo", "", ct);
            var m = Regex.Match(resp, @"<Sink>([\s\S]*?)</Sink>", RegexOptions.IgnoreCase);
            if (!m.Success) return;
            var sink = WebUtility.HtmlDecode(m.Groups[1].Value);
            dev.SinkProtocolInfo = sink;
            dev.SupportsDsd = sink.Contains("dsf", StringComparison.OrdinalIgnoreCase)
                              || sink.Contains("dff", StringComparison.OrdinalIgnoreCase)
                              || sink.Contains("dsd", StringComparison.OrdinalIgnoreCase);
            dev.SupportsFlac = sink.Contains("flac", StringComparison.OrdinalIgnoreCase) || string.IsNullOrWhiteSpace(sink);
            dev.SupportsWav = sink.Contains("wav", StringComparison.OrdinalIgnoreCase)
                              || sink.Contains("L16", StringComparison.OrdinalIgnoreCase)
                              || string.IsNullOrWhiteSpace(sink);
        }
        catch { }
    }

    public async Task<bool> PlayTrackAsync(DlnaDevice dev, TrackItem track, string serverBaseUrl, string? preferredMode, CancellationToken ct)
    {
        // Choose optimal lossless format for EF499 / DLNA renderer!
        string mode = (preferredMode ?? "auto").ToLowerInvariant();
        string ext = track.Ext;
        if (mode == "auto")
        {
            if (track.IsCue || track.Ext is "ape" or "tak" or "tta" or "wv")
            {
                mode = "wav";
                ext = "wav";
            }
            else if (track.IsDsd)
            {
                if (dev.SupportsDsd) { mode = "raw"; ext = track.Ext; }
                else { mode = "wav"; ext = "wav"; }
            }
            else if (track.Ext == "flac" && !dev.SupportsFlac)
            {
                mode = "wav"; ext = "wav";
            }
            else
            {
                mode = "raw";
            }
        }
        else if (mode == "wav") ext = "wav";
        else if (mode == "flac") ext = "flac";

        // Cap EF499 R2R DAC safe max sample rate at 192000Hz when transcoding
        string maxSrQuery = dev.FriendlyName.Contains("EF499", StringComparison.OrdinalIgnoreCase) || dev.ModelName.Contains("EF499", StringComparison.OrdinalIgnoreCase)
            ? "&maxSr=192000"
            : "";
        var streamUrl = $"{serverBaseUrl.TrimEnd('/')}/api/stream/{track.Id}.{ext}?mode={mode}{maxSrQuery}";
        var coverUrl = $"{serverBaseUrl.TrimEnd('/')}/api/cover/{track.Id}.jpg";
        var mime = AudioStreamService.GetMimeType(ext);
        var didl = BuildDidlLite(track, streamUrl, coverUrl, mime, ext);

        var setUriBody =
            "<InstanceID>0</InstanceID>" +
            $"<CurrentURI>{SecurityElement.Escape(streamUrl)}</CurrentURI>" +
            $"<CurrentURIMetaData>{SecurityElement.Escape(didl)}</CurrentURIMetaData>";

        await SendSoapAsync(dev.AvTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1", "Stop", "<InstanceID>0</InstanceID>", ct);
        await SendSoapAsync(dev.AvTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1", "SetAVTransportURI", setUriBody, ct);
        await SendSoapAsync(dev.AvTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1", "Play", "<InstanceID>0</InstanceID><Speed>1</Speed>", ct);
        return true;
    }

    public async Task ControlAsync(DlnaDevice dev, string action, double value, CancellationToken ct)
    {
        switch (action.ToLowerInvariant())
        {
            case "pause":
                await SendSoapAsync(dev.AvTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1", "Pause", "<InstanceID>0</InstanceID>", ct);
                break;
            case "play":
            case "resume":
                await SendSoapAsync(dev.AvTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1", "Play", "<InstanceID>0</InstanceID><Speed>1</Speed>", ct);
                break;
            case "stop":
                await SendSoapAsync(dev.AvTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1", "Stop", "<InstanceID>0</InstanceID>", ct);
                break;
            case "seek":
                var ts = TimeSpan.FromSeconds(Math.Max(0, value));
                var rel = $"{(int)ts.TotalHours:00}:{ts.Minutes:00}:{ts.Seconds:00}";
                await SendSoapAsync(dev.AvTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1", "Seek",
                    $"<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>{rel}</Target>", ct);
                break;
            case "volume":
                if (!string.IsNullOrEmpty(dev.RenderingControlUrl))
                {
                    int v = Math.Clamp((int)Math.Round(value), 0, 100);
                    await SendSoapAsync(dev.RenderingControlUrl, "urn:schemas-upnp-org:service:RenderingControl:1", "SetVolume",
                        $"<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredVolume>{v}</DesiredVolume>", ct);
                }
                break;
        }
    }

    public async Task<object> GetStatusAsync(DlnaDevice dev, CancellationToken ct)
    {
        string state = "STOPPED";
        double relSec = 0, durSec = 0;
        int vol = -1;
        try
        {
            var ti = await SendSoapAsync(dev.AvTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1", "GetTransportInfo", "<InstanceID>0</InstanceID>", ct);
            var sm = Regex.Match(ti, @"<CurrentTransportState>([^<]+)</CurrentTransportState>", RegexOptions.IgnoreCase);
            if (sm.Success) state = sm.Groups[1].Value.Trim();

            var pi = await SendSoapAsync(dev.AvTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1", "GetPositionInfo", "<InstanceID>0</InstanceID>", ct);
            var rm = Regex.Match(pi, @"<RelTime>([^<]+)</RelTime>", RegexOptions.IgnoreCase);
            var dm = Regex.Match(pi, @"<TrackDuration>([^<]+)</TrackDuration>", RegexOptions.IgnoreCase);
            if (rm.Success) relSec = ParseHms(rm.Groups[1].Value);
            if (dm.Success) durSec = ParseHms(dm.Groups[1].Value);

            if (!string.IsNullOrEmpty(dev.RenderingControlUrl))
            {
                var vr = await SendSoapAsync(dev.RenderingControlUrl, "urn:schemas-upnp-org:service:RenderingControl:1", "GetVolume",
                    "<InstanceID>0</InstanceID><Channel>Master</Channel>", ct);
                var vm = Regex.Match(vr, @"<CurrentVolume>(\d+)</CurrentVolume>", RegexOptions.IgnoreCase);
                if (vm.Success && int.TryParse(vm.Groups[1].Value, out var vv)) vol = vv;
            }
        }
        catch { }

        return new { deviceId = dev.Id, friendlyName = dev.FriendlyName, state, position = relSec, duration = durSec, volume = vol };
    }

    private async Task<string> SendSoapAsync(string controlUrl, string serviceType, string action, string bodyXml, CancellationToken ct)
    {
        var envelope =
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>" +
            "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">" +
            $"<s:Body><u:{action} xmlns:u=\"{serviceType}\">{bodyXml}</u:{action}></s:Body></s:Envelope>";

        using var req = new HttpRequestMessage(HttpMethod.Post, controlUrl);
        req.Headers.Add("SOAPACTION", $"\"{serviceType}#{action}\"");
        req.Content = new StringContent(envelope, Encoding.UTF8, "text/xml");
        using var resp = await _http.SendAsync(req, ct);
        return await resp.Content.ReadAsStringAsync(ct);
    }

    private static string BuildDidlLite(TrackItem track, string streamUrl, string coverUrl, string mime, string ext)
    {
        var ts = TimeSpan.FromSeconds(Math.Max(0, track.Duration));
        var durStr = $"{(int)ts.TotalHours}:{ts.Minutes:00}:{ts.Seconds:00}";
        var proto = $"http-get:*:{mime}:{AudioStreamService.GetDlnaProfileHeader(ext)}";
        return
            "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" " +
            "xmlns:dc=\"http://purl.org/dc/elements/1.1/\" " +
            "xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">" +
            $"<item id=\"{SecurityElement.Escape(track.Id)}\" parentID=\"0\" restricted=\"1\">" +
            $"<dc:title>{SecurityElement.Escape(track.Title)}</dc:title>" +
            $"<upnp:artist>{SecurityElement.Escape(track.Artist)}</upnp:artist>" +
            $"<upnp:album>{SecurityElement.Escape(track.Album)}</upnp:album>" +
            $"<upnp:albumArtURI>{SecurityElement.Escape(coverUrl)}</upnp:albumArtURI>" +
            "<upnp:class>object.item.audioItem.musicTrack</upnp:class>" +
            $"<res protocolInfo=\"{SecurityElement.Escape(proto)}\" duration=\"{durStr}\" sampleFrequency=\"{track.SampleRate}\" bitsPerSample=\"{track.BitDepth}\" nrAudioChannels=\"{track.Channels}\">{SecurityElement.Escape(streamUrl)}</res>" +
            "</item></DIDL-Lite>";
    }

    private static double ParseHms(string s)
    {
        var parts = (s ?? "").Trim().Split(':');
        if (parts.Length == 3 &&
            double.TryParse(parts[0], out var h) &&
            double.TryParse(parts[1], out var m) &&
            double.TryParse(parts[2], out var sec))
            return h * 3600 + m * 60 + sec;
        return 0;
    }
}
