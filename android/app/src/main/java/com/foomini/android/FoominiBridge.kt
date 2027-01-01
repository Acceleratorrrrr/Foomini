package com.foomini.android

import android.content.Context
import android.webkit.JavascriptInterface
import android.webkit.WebView
import com.foomini.android.model.OutputRoute
import com.foomini.android.model.Track
import com.foomini.android.net.FoominiApiClient
import com.foomini.android.net.ServerDiscovery
import com.foomini.android.service.PlaybackService
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

/**
 * Clean Native <-> Modern WebView JavaScript Bridge (`window.FoominiNative`).
 * Mirrors desktop Foomini's async RPC bridge pattern so the WebView UI stays fluid at 60 FPS!
 */
class FoominiBridge(
    private val context: Context,
    private val webView: WebView,
    private val getService: () -> PlaybackService?,
) {
    private val bg = Executors.newCachedThreadPool()
    private val prefs = context.getSharedPreferences("foomini_prefs", Context.MODE_PRIVATE)
    private val kvPrefs = context.getSharedPreferences("foomini_lyrics_cfg", Context.MODE_PRIVATE)
    private val profileRoot: File by lazy {
        File(context.filesDir, "foomini_profile").apply { mkdirs() }
    }

    private fun resolveProfileFile(rawPath: String): File? {
        var rel = rawPath.replace('\\', '/').trim()
        val prefixes = listOf("android://profile/", "android://profile", profileRoot.absolutePath.replace('\\', '/') + "/")
        for (p in prefixes) {
            if (rel.startsWith(p, ignoreCase = true)) {
                rel = rel.substring(p.length)
                break
            }
        }
        rel = rel.trimStart('/')
        val target = if (rel.isEmpty()) profileRoot else File(profileRoot, rel)
        val rootCanon = profileRoot.canonicalPath
        val targetCanon = target.canonicalPath
        if (targetCanon != rootCanon && !targetCanon.startsWith(rootCanon + File.separator)) {
            return null
        }
        return target
    }

    fun pushEvent(eventName: String, payloadJson: String) {
        val js = "window.__foominiOnNativeEvent && window.__foominiOnNativeEvent(${JSONObject.quote(eventName)}, $payloadJson);"
        webView.post { webView.evaluateJavascript(js, null) }
    }

    private fun resolveCallback(cbId: String, json: String) {
        val safeJson = json.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
        val js = "window.__foominiResolve && window.__foominiResolve(${JSONObject.quote(cbId)}, $safeJson);"
        webView.post { webView.evaluateJavascript(js, null) }
    }

    @JavascriptInterface
    fun getSavedConfig(): String {
        return JSONObject().apply {
            put("serverUrl", prefs.getString("serverUrl", "") ?: "")
            put("remoteServerUrl", prefs.getString("remoteServerUrl", "") ?: "")
            put("activeServerUrl", prefs.getString("activeServerUrl", "") ?: "")
            put("streamQuality", prefs.getString("streamQuality", "auto") ?: "auto")
            put("accessToken", prefs.getString("accessToken", "") ?: "")
            put("writeKey", prefs.getString("writeKey", "") ?: "")
            put("isRemoteRoute", prefs.getBoolean("isRemoteRoute", false))
            put("lastDlnaLocation", prefs.getString("lastDlnaLocation", "") ?: "")
            put("usbFixedVolume", prefs.getBoolean("usbFixedVolume", true))
            put("usbPreferDop", prefs.getBoolean("usbPreferDop", true))
            put("dlnaPreferDsd", prefs.getBoolean("dlnaPreferDsd", true))
            put("dlnaGapless", prefs.getBoolean("dlnaGapless", true))
            put("coverMode", prefs.getString("coverMode", "square") ?: "square")
        }.toString()
    }

    @JavascriptInterface
    fun saveConfig(jsonStr: String) {
        try {
            val o = JSONObject(jsonStr)
            val ed = prefs.edit()
            if (o.has("serverUrl")) ed.putString("serverUrl", o.optString("serverUrl"))
            if (o.has("remoteServerUrl")) ed.putString("remoteServerUrl", o.optString("remoteServerUrl"))
            if (o.has("activeServerUrl")) ed.putString("activeServerUrl", o.optString("activeServerUrl"))
            if (o.has("streamQuality")) ed.putString("streamQuality", o.optString("streamQuality", "auto"))
            if (o.has("accessToken")) ed.putString("accessToken", o.optString("accessToken", ""))
            if (o.has("writeKey")) ed.putString("writeKey", o.optString("writeKey", ""))
            if (o.has("isRemoteRoute")) ed.putBoolean("isRemoteRoute", o.optBoolean("isRemoteRoute", false))
            if (o.has("lastDlnaLocation")) ed.putString("lastDlnaLocation", o.optString("lastDlnaLocation"))
            if (o.has("usbFixedVolume")) ed.putBoolean("usbFixedVolume", o.optBoolean("usbFixedVolume", true))
            if (o.has("usbPreferDop")) ed.putBoolean("usbPreferDop", o.optBoolean("usbPreferDop", true))
            if (o.has("dlnaPreferDsd")) ed.putBoolean("dlnaPreferDsd", o.optBoolean("dlnaPreferDsd", true))
            if (o.has("dlnaGapless")) ed.putBoolean("dlnaGapless", o.optBoolean("dlnaGapless", true))
            if (o.has("coverMode")) ed.putString("coverMode", o.optString("coverMode", "square"))
            ed.apply()

            getService()?.let { svc ->
                val activeBase = prefs.getString("activeServerUrl", null)?.takeIf { it.isNotBlank() }
                    ?: prefs.getString("serverUrl", "") ?: ""
                if (activeBase.isNotBlank()) svc.serverBaseUrl = activeBase
                svc.setStreamOptions(
                    prefs.getString("streamQuality", "auto") ?: "auto",
                    prefs.getBoolean("isRemoteRoute", false),
                    prefs.getString("accessToken", "") ?: "",
                )
                svc.setUsbOptions(
                    prefs.getBoolean("usbFixedVolume", true),
                    prefs.getBoolean("usbPreferDop", true),
                )
                svc.setDlnaOptions(
                    prefs.getBoolean("dlnaPreferDsd", true),
                    prefs.getBoolean("dlnaGapless", true),
                )
            }
        } catch (_: Exception) {}
    }

    @JavascriptInterface
    fun getState(): String {
        return getService()?.buildStateJson()?.toString() ?: """{"state":"stopped"}"""
    }

    @JavascriptInterface
    fun getQueue(): String {
        return getService()?.getQueueJson()?.toString() ?: "[]"
    }

    @JavascriptInterface
    fun discoverServersAsync(cbId: String) {
        bg.execute {
            val arr = ServerDiscovery.discoverServers(1800)
            resolveCallback(cbId, arr.toString())
        }
    }

    @JavascriptInterface
    fun httpGetAsync(cbId: String, url: String) {
        httpGetWithTimeoutAsync(cbId, url, 10000)
    }

    @JavascriptInterface
    fun httpGetWithTimeoutAsync(cbId: String, url: String, timeoutMs: Int) {
        bg.execute {
            val token = prefs.getString("accessToken", "") ?: ""
            val wkey = prefs.getString("writeKey", "") ?: ""
            val body = try {
                FoominiApiClient.getJson(url, timeoutMs.coerceIn(500, 20000), token, wkey)
            } catch (e: Exception) {
                """{"ok":false,"error":${JSONObject.quote(e.message ?: "NETWORK_ERROR")}}"""
            }
            resolveCallback(cbId, body)
        }
    }

    @JavascriptInterface
    fun httpPostAsync(cbId: String, url: String, payload: String) {
        bg.execute {
            val token = prefs.getString("accessToken", "") ?: ""
            val wkey = prefs.getString("writeKey", "") ?: ""
            val body = try {
                FoominiApiClient.postJson(url, payload, 10000, token, wkey)
            } catch (e: Exception) {
                """{"ok":false,"error":${JSONObject.quote(e.message ?: "NETWORK_ERROR")}}"""
            }
            resolveCallback(cbId, body)
        }
    }

    @JavascriptInterface
    fun httpRequestAsync(
        cbId: String,
        method: String,
        url: String,
        body: String,
        headersJson: String,
        timeoutMs: Int,
    ) {
        bg.execute {
            val res = FoominiApiClient.httpRequest(method, url, body, headersJson, timeoutMs)
            resolveCallback(cbId, res.toString())
        }
    }

    @JavascriptInterface
    fun profileListAsync(cbId: String, dirPath: String) {
        bg.execute {
            val out = JSONObject()
            try {
                val dir = resolveProfileFile(dirPath)
                if (dir != null && dir.exists() && dir.isDirectory) {
                    val names = JSONArray()
                    dir.listFiles()?.forEach { f ->
                        if (f.isFile) names.put(f.name)
                    }
                    out.put("success", true)
                    out.put("files", names)
                    out.put("items", names)
                } else {
                    out.put("success", true)
                    out.put("files", JSONArray())
                    out.put("items", JSONArray())
                }
            } catch (e: Exception) {
                out.put("success", false)
                out.put("files", JSONArray())
                out.put("error", e.message ?: "LIST_ERROR")
            }
            resolveCallback(cbId, out.toString())
        }
    }

    @JavascriptInterface
    fun profileReadAsync(cbId: String, filePath: String) {
        bg.execute {
            val out = JSONObject()
            try {
                val f = resolveProfileFile(filePath)
                if (f != null && f.exists() && f.isFile) {
                    out.put("success", true)
                    out.put("content", f.readText(Charsets.UTF_8))
                } else {
                    out.put("success", false)
                    out.put("error", "NOT_FOUND")
                }
            } catch (e: Exception) {
                out.put("success", false)
                out.put("error", e.message ?: "READ_ERROR")
            }
            resolveCallback(cbId, out.toString())
        }
    }

    @JavascriptInterface
    fun profileWriteAsync(cbId: String, filePath: String, content: String) {
        bg.execute {
            val out = JSONObject()
            try {
                val f = resolveProfileFile(filePath)
                if (f == null) {
                    out.put("success", false)
                    out.put("error", "INVALID_PATH")
                } else {
                    f.parentFile?.mkdirs()
                    val tmp = File(f.parentFile, "${f.name}.tmp")
                    tmp.writeText(content, Charsets.UTF_8)
                    if (!tmp.renameTo(f)) {
                        f.writeText(content, Charsets.UTF_8)
                        tmp.delete()
                    }
                    out.put("success", true)
                }
            } catch (e: Exception) {
                out.put("success", false)
                out.put("error", e.message ?: "WRITE_ERROR")
            }
            resolveCallback(cbId, out.toString())
        }
    }

    @JavascriptInterface
    fun profileDeleteAsync(cbId: String, filePath: String) {
        bg.execute {
            val out = JSONObject()
            try {
                val f = resolveProfileFile(filePath)
                val ok = f != null && (!f.exists() || f.delete())
                out.put("success", ok)
            } catch (e: Exception) {
                out.put("success", false)
                out.put("error", e.message ?: "DELETE_ERROR")
            }
            resolveCallback(cbId, out.toString())
        }
    }

    @JavascriptInterface
    fun kvGet(key: String): String {
        val raw = kvPrefs.getString(key, null)
        return if (raw != null) {
            """{"found":true,"value":$raw}"""
        } else {
            """{"found":false}"""
        }
    }

    @JavascriptInterface
    fun kvSet(key: String, jsonVal: String) {
        kvPrefs.edit().putString(key, jsonVal).apply()
    }

    @JavascriptInterface
    fun scanLocalAudioAsync(cbId: String) {
        bg.execute {
            val arr = FoominiApiClient.scanPhoneLocalAudio(context)
            resolveCallback(cbId, arr.toString())
        }
    }

    @JavascriptInterface
    fun setQueueAndPlay(tracksJson: String, startIndex: Int, serverUrl: String) {
        bg.execute {
            try {
                val arr = JSONArray(tracksJson)
                val list = ArrayList<Track>(arr.length())
                for (i in 0 until arr.length()) {
                    list.add(Track.fromJson(arr.getJSONObject(i)))
                }
                getService()?.setQueueAndPlay(list, startIndex, serverUrl)
            } catch (_: Exception) {}
        }
    }

    @JavascriptInterface
    fun playQueueIndex(index: Int) {
        bg.execute { getService()?.playIndex(index) }
    }

    @JavascriptInterface
    fun togglePlayPause() {
        bg.execute { getService()?.togglePlayPause() }
    }

    @JavascriptInterface
    fun next() {
        bg.execute { getService()?.next(false) }
    }

    @JavascriptInterface
    fun previous() {
        bg.execute { getService()?.previous() }
    }

    @JavascriptInterface
    fun seekTo(seconds: Double) {
        bg.execute { getService()?.seekTo(seconds) }
    }

    @JavascriptInterface
    fun setVolume(vol0To100: Int) {
        bg.execute { getService()?.setVolume(vol0To100) }
    }

    @JavascriptInterface
    fun setPlayMode(mode: String) {
        getService()?.let {
            it.playMode = mode
            pushEvent("state", it.buildStateJson().toString())
        }
    }

    @JavascriptInterface
    fun requestUsbPermission(): Boolean {
        return getService()?.usbDac?.requestPermissionForPrimaryDac() ?: false
    }

    @JavascriptInterface
    fun selectOutputRoute(routeName: String, dlnaDeviceId: String) {
        val route = try {
            OutputRoute.valueOf(routeName)
        } catch (_: Exception) {
            OutputRoute.LOCAL_AUTO
        }
        getService()?.selectOutputRoute(route, dlnaDeviceId.ifEmpty { null })
    }

    @JavascriptInterface
    fun scanDlnaAsync(cbId: String) {
        bg.execute {
            val svc = getService()
            val list = svc?.dlnaManager?.discover(2600) ?: emptyList()
            val arr = JSONArray()
            list.forEach { arr.put(it.toJson()) }
            resolveCallback(cbId, arr.toString())
        }
    }

    @JavascriptInterface
    fun addManualDlnaAsync(cbId: String, locationUrl: String) {
        bg.execute {
            val svc = getService()
            val dev = svc?.dlnaManager?.probeDeviceDescription(locationUrl.trim())
            if (dev != null) {
                prefs.edit().putString("lastDlnaLocation", dev.location).apply()
                resolveCallback(cbId, JSONObject().put("ok", true).put("device", dev.toJson()).toString())
            } else {
                resolveCallback(cbId, """{"ok":false,"error":"无法解析设备描述 XML"}""")
            }
        }
    }
}
