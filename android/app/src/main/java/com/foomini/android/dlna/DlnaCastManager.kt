package com.foomini.android.dlna

import android.content.Context
import android.net.wifi.WifiManager
import android.util.Log
import com.foomini.android.model.DlnaRenderer
import com.foomini.android.model.Track
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.URI
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.regex.Pattern

data class DlnaStatus(
    val transportState: String = "STOPPED", // PLAYING, PAUSED_PLAYBACK, STOPPED, TRANSITIONING, NO_MEDIA_PRESENT
    val positionSec: Double = 0.0,
    val durationSec: Double = 0.0,
    val volume: Int = -1,
    val currentUri: String = "",
)

/**
 * Pure-Kotlin UPnP / DLNA Control Point tuned specifically for HiFiMAN EF499 & Hi-Fi Network Renderers.
 *
 * Key audiophile guarantees:
 *  - Zero phone relay for PC tracks: sends EF499 the PC Foomini Cast Server LAN HTTP URL directly!
 *  - Queries ConnectionManager:GetProtocolInfo to match FLAC / WAV / DSD capabilities automatically.
 *  - Caps transcoded streams safely to 192kHz / 24-bit for HiFiMAN EF499's Philips R2R DAC, with optional DSD Direct toggle.
 *  - Supports Gapless playback via SetNextAVTransportURI with graceful fallback if a renderer rejects it.
 *  - Uses WifiManager.MulticastLock during SSDP discovery + supports manual XML location URL fallback.
 */
class DlnaCastManager(private val context: Context) {

    companion object {
        private const val TAG = "FoominiDlna"
        private const val AVT_NS = "urn:schemas-upnp-org:service:AVTransport:1"
        private const val RC_NS = "urn:schemas-upnp-org:service:RenderingControl:1"
        private const val CM_NS = "urn:schemas-upnp-org:service:ConnectionManager:1"
        private val LOCATION_RX = Pattern.compile("^LOCATION:\\s*(\\S+)", Pattern.CASE_INSENSITIVE or Pattern.MULTILINE)
    }

    private val devices = ConcurrentHashMap<String, DlnaRenderer>()
    @Volatile var activeRenderer: DlnaRenderer? = null
    @Volatile var preferDsdDirectOnDlna: Boolean = true
    @Volatile var enableGapless: Boolean = true

    fun getDevices(): List<DlnaRenderer> = devices.values.sortedWith(
        compareByDescending<DlnaRenderer> { it.isHiFiPriority }.thenBy { it.friendlyName.lowercase() }
    )

    fun getDeviceById(id: String): DlnaRenderer? = devices[id]

    fun discover(timeoutMs: Int = 2600): List<DlnaRenderer> {
        val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
        val lock = wifi?.createMulticastLock("FoominiSsdpLock")?.apply {
            setReferenceCounted(false)
            try { acquire() } catch (_: Exception) {}
        }

        val locations = LinkedHashSet<String>()
        try {
            DatagramSocket().use { sock ->
                sock.soTimeout = 350
                sock.broadcast = true
                val mcast = InetAddress.getByName("239.255.255.250")
                val targets = listOf(
                    "urn:schemas-upnp-org:device:MediaRenderer:1",
                    "urn:schemas-upnp-org:service:AVTransport:1",
                    "ssdp:all",
                )
                for (st in targets) {
                    val req = ("M-SEARCH * HTTP/1.1\r\n" +
                        "HOST: 239.255.255.250:1900\r\n" +
                        "MAN: \"ssdp:discover\"\r\n" +
                        "MX: 2\r\n" +
                        "ST: $st\r\n" +
                        "USER-AGENT: FoominiAndroid/2.1 UPnP/1.1\r\n\r\n").toByteArray(Charsets.US_ASCII)
                    try {
                        sock.send(DatagramPacket(req, req.size, mcast, 1900))
                    } catch (_: Exception) {}
                }

                val deadline = System.currentTimeMillis() + timeoutMs
                val buf = ByteArray(4096)
                while (System.currentTimeMillis() < deadline) {
                    try {
                        val pkt = DatagramPacket(buf, buf.size)
                        sock.receive(pkt)
                        val resp = String(pkt.data, 0, pkt.length, Charsets.UTF_8)
                        val m = LOCATION_RX.matcher(resp)
                        if (m.find()) {
                            m.group(1)?.trim()?.let { locations.add(it) }
                        }
                    } catch (_: Exception) {
                        // socket timeout tick
                    }
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "SSDP discovery warning: ${e.message}")
        } finally {
            try { if (lock?.isHeld == true) lock.release() } catch (_: Exception) {}
        }

        for (loc in locations) {
            probeDeviceDescription(loc)
        }
        return getDevices()
    }

    fun probeDeviceDescription(locationUrl: String): DlnaRenderer? {
        return try {
            val xml = httpGetText(locationUrl, 4000) ?: return null
            val friendlyName = extractXmlTag(xml, "friendlyName").ifEmpty { URI(locationUrl).host ?: locationUrl }
            val manufacturer = extractXmlTag(xml, "manufacturer")
            val modelName = extractXmlTag(xml, "modelName")
            val udn = extractXmlTag(xml, "UDN").ifEmpty { locationUrl }

            val baseUri = URI(locationUrl)
            var avtUrl = ""
            var rcUrl = ""
            var cmUrl = ""

            val svcPattern = Pattern.compile("<service>([\\s\\S]*?)</service>", Pattern.CASE_INSENSITIVE)
            val sm = svcPattern.matcher(xml)
            while (sm.find()) {
                val blk = sm.group(1) ?: continue
                val st = extractXmlTag(blk, "serviceType")
                val cu = extractXmlTag(blk, "controlURL")
                if (cu.isEmpty()) continue
                val full = baseUri.resolve(cu).toString()
                when {
                    st.contains("AVTransport", true) -> avtUrl = full
                    st.contains("RenderingControl", true) -> rcUrl = full
                    st.contains("ConnectionManager", true) -> cmUrl = full
                }
            }
            if (avtUrl.isEmpty()) return null

            val combined = "$friendlyName $manufacturer $modelName".lowercase()
            val isHiFi = combined.contains("ef499") || combined.contains("ef500") || combined.contains("ef600")
                || combined.contains("hifiman") || combined.contains("serenade") || combined.contains("wiim")
                || combined.contains("eversolo") || combined.contains("matrix") || combined.contains("fiio")
                || combined.contains("marantz") || combined.contains("denon")

            var supFlac = true
            var supWav = true
            var supDsd = false
            if (cmUrl.isNotEmpty()) {
                val protoResp = sendSoap(cmUrl, CM_NS, "GetProtocolInfo", "")
                val sink = unescapeXml(extractXmlTag(protoResp ?: "", "Sink"))
                if (sink.isNotEmpty()) {
                    supFlac = sink.contains("flac", true)
                    supWav = sink.contains("wav", true) || sink.contains("L16", true)
                    supDsd = sink.contains("dsf", true) || sink.contains("dff", true) || sink.contains("dsd", true)
                }
            }

            val renderer = DlnaRenderer(
                id = udn,
                friendlyName = friendlyName,
                manufacturer = manufacturer,
                modelName = modelName,
                location = locationUrl,
                host = baseUri.host ?: "",
                avTransportUrl = avtUrl,
                renderingControlUrl = rcUrl,
                connectionManagerUrl = cmUrl,
                isHiFiPriority = isHiFi,
                supportsFlac = supFlac,
                supportsWav = supWav,
                supportsDsd = supDsd,
                supportsGapless = true,
            )
            devices[renderer.id] = renderer
            Log.i(TAG, "Discovered DLNA renderer: ${renderer.friendlyName} (${renderer.host}) HiFi=${renderer.isHiFiPriority} FLAC=$supFlac WAV=$supWav DSD=$supDsd")
            renderer
        } catch (e: Exception) {
            Log.w(TAG, "Probe failed for $locationUrl: ${e.message}")
            null
        }
    }

    fun buildStreamSpecForRenderer(
        renderer: DlnaRenderer,
        track: Track,
        pcServerBaseUrl: String,
        localFileServer: LocalHttpFileServer?,
    ): Triple<String, String, String> {
        val isEf499 = renderer.friendlyName.contains("EF499", true) || renderer.modelName.contains("EF499", true)
        if (track.isLocal && localFileServer != null) {
            val url = localFileServer.registerTrack(track)
            val ext = track.ext.ifEmpty { "flac" }
            return Triple(url, mimeForExt(ext), ext)
        }

        val base = pcServerBaseUrl.trimEnd('/')
        val maxSr = if (isEf499) "&maxSr=192000" else ""

        val (mode, ext) = when {
            track.isCue || track.ext.lowercase() in setOf("ape", "tak", "tta", "wv") -> "wav" to "wav"
            track.isDsd -> {
                if (preferDsdDirectOnDlna && renderer.supportsDsd) "raw" to track.ext.lowercase().ifEmpty { "dsf" }
                else "wav" to "wav"
            }
            track.ext.lowercase() == "flac" && !renderer.supportsFlac -> "wav" to "wav"
            track.canRawStream && (!isEf499 || track.sampleRate <= 192000) -> "raw" to track.ext.lowercase().ifEmpty { "flac" }
            else -> "wav" to "wav"
        }

        val url = "$base/api/stream/${track.id}.$ext?mode=$mode$maxSr"
        return Triple(url, mimeForExt(ext), ext)
    }

    fun playTrack(
        renderer: DlnaRenderer,
        track: Track,
        pcServerBaseUrl: String,
        localFileServer: LocalHttpFileServer?,
    ): Boolean {
        val (streamUrl, mime, ext) = buildStreamSpecForRenderer(renderer, track, pcServerBaseUrl, localFileServer)
        val coverUrl = if (track.isLocal) "" else "${pcServerBaseUrl.trimEnd('/')}/api/cover/${track.id}.jpg"
        val didl = buildDidlLite(track, streamUrl, coverUrl, mime, ext)

        // Stop existing playback cleanly before loading new URI (prevents stuck state on some EF499 firmware!)
        sendSoap(renderer.avTransportUrl, AVT_NS, "Stop", "<InstanceID>0</InstanceID>")
        val setBody = "<InstanceID>0</InstanceID>" +
            "<CurrentURI>${escapeXml(streamUrl)}</CurrentURI>" +
            "<CurrentURIMetaData>${escapeXml(didl)}</CurrentURIMetaData>"
        val setResp = sendSoap(renderer.avTransportUrl, AVT_NS, "SetAVTransportURI", setBody)
        if (setResp == null) {
            Log.e(TAG, "SetAVTransportURI failed on ${renderer.friendlyName} for $streamUrl")
            return false
        }
        val playResp = sendSoap(renderer.avTransportUrl, AVT_NS, "Play", "<InstanceID>0</InstanceID><Speed>1</Speed>")
        return playResp != null
    }

    fun setNextTrackGapless(
        renderer: DlnaRenderer,
        nextTrack: Track,
        pcServerBaseUrl: String,
        localFileServer: LocalHttpFileServer?,
    ): Boolean {
        if (!enableGapless) return false
        val (streamUrl, mime, ext) = buildStreamSpecForRenderer(renderer, nextTrack, pcServerBaseUrl, localFileServer)
        val coverUrl = if (nextTrack.isLocal) "" else "${pcServerBaseUrl.trimEnd('/')}/api/cover/${nextTrack.id}.jpg"
        val didl = buildDidlLite(nextTrack, streamUrl, coverUrl, mime, ext)
        val body = "<InstanceID>0</InstanceID>" +
            "<NextURI>${escapeXml(streamUrl)}</NextURI>" +
            "<NextURIMetaData>${escapeXml(didl)}</NextURIMetaData>"
        return sendSoap(renderer.avTransportUrl, AVT_NS, "SetNextAVTransportURI", body) != null
    }

    fun pause(renderer: DlnaRenderer): Boolean =
        sendSoap(renderer.avTransportUrl, AVT_NS, "Pause", "<InstanceID>0</InstanceID>") != null

    fun resume(renderer: DlnaRenderer): Boolean =
        sendSoap(renderer.avTransportUrl, AVT_NS, "Play", "<InstanceID>0</InstanceID><Speed>1</Speed>") != null

    fun stop(renderer: DlnaRenderer): Boolean =
        sendSoap(renderer.avTransportUrl, AVT_NS, "Stop", "<InstanceID>0</InstanceID>") != null

    fun seek(renderer: DlnaRenderer, sec: Double): Boolean {
        val hms = formatHms(sec)
        return sendSoap(
            renderer.avTransportUrl, AVT_NS, "Seek",
            "<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>$hms</Target>"
        ) != null
    }

    fun setVolume(renderer: DlnaRenderer, vol0To100: Int): Boolean {
        if (renderer.renderingControlUrl.isEmpty()) return false
        val v = vol0To100.coerceIn(0, 100)
        return sendSoap(
            renderer.renderingControlUrl, RC_NS, "SetVolume",
            "<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredVolume>$v</DesiredVolume>"
        ) != null
    }

    fun getStatus(renderer: DlnaRenderer): DlnaStatus {
        val ti = sendSoap(renderer.avTransportUrl, AVT_NS, "GetTransportInfo", "<InstanceID>0</InstanceID>")
        val state = extractXmlTag(ti ?: "", "CurrentTransportState").ifEmpty { "STOPPED" }

        val pi = sendSoap(renderer.avTransportUrl, AVT_NS, "GetPositionInfo", "<InstanceID>0</InstanceID>")
        val pos = parseHms(extractXmlTag(pi ?: "", "RelTime"))
        val dur = parseHms(extractXmlTag(pi ?: "", "TrackDuration"))
        val curUri = unescapeXml(extractXmlTag(pi ?: "", "TrackURI"))

        var vol = -1
        if (renderer.renderingControlUrl.isNotEmpty()) {
            val vr = sendSoap(renderer.renderingControlUrl, RC_NS, "GetVolume", "<InstanceID>0</InstanceID><Channel>Master</Channel>")
            vol = extractXmlTag(vr ?: "", "CurrentVolume").toIntOrNull() ?: -1
        }
        return DlnaStatus(state, pos, dur, vol, curUri)
    }

    private fun sendSoap(controlUrl: String, serviceType: String, action: String, bodyXml: String): String? {
        return try {
            val env = "<?xml version=\"1.0\" encoding=\"utf-8\"?>" +
                "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" " +
                "s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">" +
                "<s:Body><u:$action xmlns:u=\"$serviceType\">$bodyXml</u:$action></s:Body></s:Envelope>"
            val bytes = env.toByteArray(Charsets.UTF_8)
            val conn = (URL(controlUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 4000
                readTimeout = 6000
                doOutput = true
                setRequestProperty("Content-Type", "text/xml; charset=\"utf-8\"")
                setRequestProperty("SOAPACTION", "\"$serviceType#$action\"")
                setRequestProperty("Content-Length", bytes.size.toString())
            }
            try {
                conn.outputStream.use { it.write(bytes) }
                val code = conn.responseCode
                val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                val resp = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
                if (code in 200..299) resp else null
            } finally {
                conn.disconnect()
            }
        } catch (e: Exception) {
            Log.w(TAG, "SOAP $action failed on $controlUrl: ${e.message}")
            null
        }
    }

    private fun httpGetText(urlStr: String, timeoutMs: Int): String? {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            connectTimeout = timeoutMs
            readTimeout = timeoutMs
        }
        return try {
            if (conn.responseCode in 200..299) {
                conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            } else null
        } finally {
            conn.disconnect()
        }
    }

    private fun buildDidlLite(track: Track, streamUrl: String, coverUrl: String, mime: String, ext: String): String {
        val dur = formatHms(track.duration)
        val pn = if (ext == "mp3") "DLNA.ORG_PN=MP3;" else ""
        val proto = "http-get:*:$mime:${pn}DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000"
        val artTag = if (coverUrl.isNotEmpty()) "<upnp:albumArtURI>${escapeXml(coverUrl)}</upnp:albumArtURI>" else ""
        return "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" " +
            "xmlns:dc=\"http://purl.org/dc/elements/1.1/\" " +
            "xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">" +
            "<item id=\"${escapeXml(track.id)}\" parentID=\"0\" restricted=\"1\">" +
            "<dc:title>${escapeXml(track.title)}</dc:title>" +
            "<upnp:artist>${escapeXml(track.artist)}</upnp:artist>" +
            "<upnp:album>${escapeXml(track.album)}</upnp:album>" +
            artTag +
            "<upnp:class>object.item.audioItem.musicTrack</upnp:class>" +
            "<res protocolInfo=\"${escapeXml(proto)}\" duration=\"$dur\" " +
            "sampleFrequency=\"${track.sampleRate}\" bitsPerSample=\"${track.bitDepth}\" nrAudioChannels=\"${track.channels}\">" +
            "${escapeXml(streamUrl)}</res></item></DIDL-Lite>"
    }

    private fun mimeForExt(ext: String): String = when (ext.lowercase()) {
        "flac" -> "audio/flac"
        "wav", "wave" -> "audio/wav"
        "mp3" -> "audio/mpeg"
        "m4a", "aac" -> "audio/mp4"
        "dsf" -> "audio/x-dsf"
        "dff" -> "audio/x-dff"
        "ogg" -> "audio/ogg"
        "opus" -> "audio/opus"
        else -> "audio/wav"
    }

    private fun formatHms(sec: Double): String {
        val total = sec.coerceAtLeast(0.0).toLong()
        val h = total / 3600
        val m = (total % 3600) / 60
        val s = total % 60
        return String.format("%02d:%02d:%02d", h, m, s)
    }

    private fun parseHms(s: String): Double {
        val p = s.trim().split(":")
        if (p.size != 3) return 0.0
        val h = p[0].toDoubleOrNull() ?: return 0.0
        val m = p[1].toDoubleOrNull() ?: return 0.0
        val sec = p[2].toDoubleOrNull() ?: return 0.0
        return h * 3600.0 + m * 60.0 + sec
    }

    private fun extractXmlTag(xml: String, tag: String): String {
        val rx = Pattern.compile("<(?:[\\w-]+:)?$tag[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?$tag>", Pattern.CASE_INSENSITIVE)
        val m = rx.matcher(xml)
        return if (m.find()) m.group(1)?.trim() ?: "" else ""
    }

    private fun escapeXml(s: String): String = s
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")
        .replace("'", "&apos;")

    private fun unescapeXml(s: String): String = s
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}
