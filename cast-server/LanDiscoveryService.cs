using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;

namespace FoominiCast;

/// <summary>
/// Lightweight UDP LAN auto-discovery responder (port 18499).
/// Foomini Android sends "FOOMINI_DISCOVER_V1" broadcast -> PC responds instantly with LAN IP, port, hostname, trackCount!
/// </summary>
public sealed class LanDiscoveryService : BackgroundService
{
    private readonly LibraryService _lib;
    private readonly int _httpPort;

    public LanDiscoveryService(LibraryService lib, int httpPort)
    {
        _lib = lib;
        _httpPort = httpPort;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        UdpClient? udp = null;
        try
        {
            udp = new UdpClient();
            udp.Client.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.ReuseAddress, true);
            udp.Client.Bind(new IPEndPoint(IPAddress.Any, _httpPort));
            Console.WriteLine($"[FoominiCast] UDP auto-discovery listening on 0.0.0.0:{_httpPort}");
        }
        catch (Exception ex)
        {
            Console.WriteLine($"[FoominiCast] UDP discovery bind warning: {ex.Message}");
            return;
        }

        using (udp)
        {
            while (!stoppingToken.IsCancellationRequested)
            {
                try
                {
                    var res = await udp.ReceiveAsync(stoppingToken);
                    var msg = Encoding.UTF8.GetString(res.Buffer).Trim();
                    if (!msg.StartsWith("FOOMINI_DISCOVER", StringComparison.OrdinalIgnoreCase)) continue;

                    var adapters = _lib.GetLanAdapters();
                    var primaryIp = adapters.FirstOrDefault()?.Ip ?? "127.0.0.1";
                    var replyObj = new
                    {
                        magic = "FOOMINI_CAST_V1",
                        name = _lib.Options.ServerName,
                        host = Environment.MachineName,
                        ip = primaryIp,
                        ips = adapters.Select(a => a.Ip).ToArray(),
                        port = _httpPort,
                        url = $"http://{primaryIp}:{_httpPort}",
                        mode = _lib.RunMode,
                        trackCount = _lib.TrackCount,
                        playlistCount = _lib.PlaylistCount,
                        version = "2.2.0",
                    };
                    var replyBytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(replyObj));
                    await udp.SendAsync(replyBytes, replyBytes.Length, res.RemoteEndPoint);
                }
                catch (OperationCanceledException) { break; }
                catch { }
            }
        }
    }
}
