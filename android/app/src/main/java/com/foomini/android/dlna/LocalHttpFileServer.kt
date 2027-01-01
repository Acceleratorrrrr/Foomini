package com.foomini.android.dlna

import android.content.Context
import android.net.Uri
import com.foomini.android.model.Track
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * Tiny LAN HTTP Range server inside Android app so even phone-local FLAC/WAV/DSF files
 * can be cast bit-perfectly to HiFiMAN EF499 over DLNA!
 */
class LocalHttpFileServer(private val context: Context) {

    private val trackMap = ConcurrentHashMap<String, Track>()
    private val pool = Executors.newCachedThreadPool()
    private var serverSocket: ServerSocket? = null
    @Volatile private var running = false
    var port: Int = 0
        private set

    fun startIfNeeded() {
        if (running) return
        try {
            val ss = ServerSocket(0)
            port = ss.localPort
            serverSocket = ss
            running = true
            Thread({
                while (running) {
                    try {
                        val client = ss.accept()
                        pool.execute { handleClient(client) }
                    } catch (_: Exception) {
                        if (!running) break
                    }
                }
            }, "FoominiLocalHttp").start()
        } catch (_: Exception) {}
    }

    fun registerTrack(track: Track): String {
        startIfNeeded()
        trackMap[track.id] = track
        val ip = getPhoneLanIp() ?: "127.0.0.1"
        val ext = track.ext.ifEmpty { "flac" }
        return "http://$ip:$port/local/${track.id}.$ext"
    }

    fun stop() {
        running = false
        try { serverSocket?.close() } catch (_: Exception) {}
        serverSocket = null
    }

    private fun handleClient(sock: Socket) {
        sock.use { s ->
            try {
                s.soTimeout = 10000
                val reader = BufferedReader(InputStreamReader(s.getInputStream(), Charsets.ISO_8859_1))
                val reqLine = reader.readLine() ?: return
                val parts = reqLine.split(" ")
                if (parts.size < 2) return
                val method = parts[0].uppercase()
                val path = parts[1].substringBefore("?")
                var rangeHeader: String? = null
                while (true) {
                    val ln = reader.readLine() ?: break
                    if (ln.isEmpty()) break
                    if (ln.startsWith("Range:", true)) rangeHeader = ln.substringAfter(":").trim()
                }

                val leaf = path.substringAfterLast("/")
                val id = leaf.substringBeforeLast(".")
                val track = trackMap[id]
                val out = s.getOutputStream()
                if (track == null || track.localUri.isEmpty()) {
                    out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n".toByteArray())
                    return
                }

                val uri = Uri.parse(track.localUri)
                val pfd = context.contentResolver.openFileDescriptor(uri, "r") ?: return
                val totalLen = pfd.statSize
                pfd.close()

                var start = 0L
                var end = if (totalLen > 0) totalLen - 1 else -1L
                var isRange = false
                if (rangeHeader != null && rangeHeader.startsWith("bytes=") && totalLen > 0) {
                    val spec = rangeHeader.removePrefix("bytes=").substringBefore(",")
                    val dash = spec.indexOf('-')
                    if (dash >= 0) {
                        val sStr = spec.substring(0, dash).trim()
                        val eStr = spec.substring(dash + 1).trim()
                        start = sStr.toLongOrNull() ?: 0L
                        end = eStr.toLongOrNull() ?: (totalLen - 1)
                        if (end >= totalLen) end = totalLen - 1
                        isRange = start <= end
                    }
                }

                val mime = when (track.ext.lowercase()) {
                    "flac" -> "audio/flac"
                    "wav" -> "audio/wav"
                    "mp3" -> "audio/mpeg"
                    "m4a" -> "audio/mp4"
                    "dsf" -> "audio/x-dsf"
                    "dff" -> "audio/x-dff"
                    else -> "application/octet-stream"
                }

                val contentLen = if (totalLen > 0) (end - start + 1) else -1L
                val status = if (isRange) "206 Partial Content" else "200 OK"
                val hdr = StringBuilder()
                hdr.append("HTTP/1.1 $status\r\n")
                hdr.append("Content-Type: $mime\r\n")
                hdr.append("Accept-Ranges: bytes\r\n")
                hdr.append("transferMode.dlna.org: Streaming\r\n")
                hdr.append("contentFeatures.dlna.org: DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000\r\n")
                if (contentLen >= 0) hdr.append("Content-Length: $contentLen\r\n")
                if (isRange) hdr.append("Content-Range: bytes $start-$end/$totalLen\r\n")
                hdr.append("Connection: close\r\n\r\n")
                out.write(hdr.toString().toByteArray(Charsets.ISO_8859_1))

                if (method == "HEAD") {
                    out.flush()
                    return
                }

                context.contentResolver.openInputStream(uri)?.use { inp ->
                    if (start > 0) inp.skip(start)
                    val buf = ByteArray(32768)
                    var rem = if (contentLen >= 0) contentLen else Long.MAX_VALUE
                    while (rem > 0) {
                        val n = inp.read(buf, 0, minOf(buf.size.toLong(), rem).toInt())
                        if (n <= 0) break
                        out.write(buf, 0, n)
                        rem -= n
                    }
                    out.flush()
                }
            } catch (_: Exception) {}
        }
    }

    private fun getPhoneLanIp(): String? {
        return try {
            NetworkInterface.getNetworkInterfaces().toList()
                .filter { it.isUp && !it.isLoopback }
                .flatMap { it.inetAddresses.toList() }
                .filterIsInstance<Inet4Address>()
                .firstOrNull { !it.isLoopbackAddress && (it.hostAddress?.startsWith("192.168.") == true || it.hostAddress?.startsWith("10.") == true || it.hostAddress?.startsWith("172.") == true) }
                ?.hostAddress
        } catch (_: Exception) {
            null
        }
    }
}
