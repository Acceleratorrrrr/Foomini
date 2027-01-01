package com.foomini.android

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.graphics.Color
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.util.LruCache
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.ByteArrayInputStream
import java.net.HttpURLConnection
import java.net.URL
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import com.foomini.android.audio.UsbExclusiveDacManager
import com.foomini.android.service.PlaybackService
import org.json.JSONObject

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var bridge: FoominiBridge
    private var playbackService: PlaybackService? = null
    private var serviceBound = false
    // 20 MB in-memory cover cache for same-origin HTTPS proxy (/pc-cover/<id>.jpg)
    private val coverCache = object : LruCache<String, Pair<String, ByteArray>>(20 * 1024 * 1024) {
        override fun sizeOf(key: String, value: Pair<String, ByteArray>): Int = value.second.size
    }

    private val serviceConn = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            val svc = (binder as PlaybackService.LocalBinder).getService()
            playbackService = svc
            serviceBound = true

            // Restore persisted preferences into service
            val prefs = getSharedPreferences("foomini_prefs", MODE_PRIVATE)
            svc.serverBaseUrl = prefs.getString("activeServerUrl", null)?.takeIf { it.isNotBlank() }
                ?: prefs.getString("serverUrl", "") ?: ""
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

            // Re-probe last known EF499/DLNA URL silently if cached
            val lastDlna = prefs.getString("lastDlnaLocation", "") ?: ""
            if (lastDlna.isNotEmpty()) {
                Thread { svc.dlnaManager.probeDeviceDescription(lastDlna) }.start()
            }

            svc.stateListener = { stateJson ->
                bridge.pushEvent("state", stateJson.toString())
            }
            bridge.pushEvent("state", svc.buildStateJson().toString())
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            serviceBound = false
            playbackService = null
        }
    }

    private val usbReceiver = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context?, intent: Intent?) {
            when (intent?.action) {
                UsbExclusiveDacManager.ACTION_USB_PERMISSION -> {
                    val granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)
                    if (granted) {
                        playbackService?.onUsbPermissionGranted()
                    } else {
                        playbackService?.let { bridge.pushEvent("state", it.buildStateJson().toString()) }
                    }
                    bridge.pushEvent("usbPermission", JSONObject().put("granted", granted).toString())
                }
                UsbManager.ACTION_USB_DEVICE_ATTACHED -> {
                    playbackService?.let { svc ->
                        bridge.pushEvent("state", svc.buildStateJson().toString())
                        bridge.pushEvent("usbAttached", JSONObject().put("attached", true).toString())
                    }
                }
                UsbManager.ACTION_USB_DEVICE_DETACHED -> {
                    playbackService?.onUsbDetached()
                }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#0A0C12"))
            overScrollMode = WebView.OVER_SCROLL_NEVER
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                mediaPlaybackRequiresUserGesture = false
                mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                allowFileAccess = false
                cacheMode = WebSettings.LOAD_DEFAULT
                textZoom = 100
            }
            webChromeClient = WebChromeClient()
        }
        setContentView(webView)

        bridge = FoominiBridge(this, webView) { playbackService }
        webView.addJavascriptInterface(bridge, "FoominiNative")

        // Serve local assets cleanly from https://appassets.androidplatform.net/assets/www/
        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val url = request.url
                val path = url.path ?: ""
                // Same-origin HTTPS cover proxy: bypasses Android WebView Mixed-Content, PNA & CORS canvas taint!
                if (url.host == "appassets.androidplatform.net" && path.startsWith("/pc-cover/")) {
                    val leaf = path.removePrefix("/pc-cover/")
                    return fetchProxiedCover(leaf)
                }
                return assetLoader.shouldInterceptRequest(url)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                playbackService?.let { bridge.pushEvent("state", it.buildStateJson().toString()) }
            }
        }

        // Propagate system bar safe-area insets to CSS variables!
        ViewCompat.setOnApplyWindowInsetsListener(webView) { _, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val d = resources.displayMetrics.density
            val topDp = (bars.top / d).toInt()
            val botDp = (bars.bottom / d).toInt()
            webView.post {
                webView.evaluateJavascript(
                    "document.documentElement.style.setProperty('--safe-top','${topDp}px');" +
                        "document.documentElement.style.setProperty('--safe-bottom','${botDp}px');",
                    null
                )
            }
            insets
        }

        webView.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")

        val svcIntent = Intent(this, PlaybackService::class.java)
        startService(svcIntent)
        bindService(svcIntent, serviceConn, Context.BIND_AUTO_CREATE)

        registerUsbReceivers()
        requestRuntimePermissions()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.action == UsbManager.ACTION_USB_DEVICE_ATTACHED) {
            playbackService?.let {
                bridge.pushEvent("state", it.buildStateJson().toString())
            }
        }
    }

    private fun registerUsbReceivers() {
        val filter = IntentFilter().apply {
            addAction(UsbExclusiveDacManager.ACTION_USB_PERMISSION)
            addAction(UsbManager.ACTION_USB_DEVICE_ATTACHED)
            addAction(UsbManager.ACTION_USB_DEVICE_DETACHED)
        }
        ContextCompat.registerReceiver(this, usbReceiver, filter, ContextCompat.RECEIVER_EXPORTED)
    }

    private fun requestRuntimePermissions() {
        val need = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                need.add(Manifest.permission.POST_NOTIFICATIONS)
            }
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_MEDIA_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                need.add(Manifest.permission.READ_MEDIA_AUDIO)
            }
        } else if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            need.add(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
        if (need.isNotEmpty()) {
            ActivityCompat.requestPermissions(this, need.toTypedArray(), 2027)
        }
    }

    private fun fetchProxiedCover(leaf: String): WebResourceResponse {
        val prefs = getSharedPreferences("foomini_prefs", MODE_PRIVATE)
        val base = (playbackService?.serverBaseUrl?.takeIf { it.isNotBlank() }
            ?: prefs.getString("activeServerUrl", null)?.takeIf { it.isNotBlank() }
            ?: prefs.getString("serverUrl", "")
            ?: "").trimEnd('/')
        val token = prefs.getString("accessToken", "") ?: ""
        if (base.isEmpty() || leaf.isEmpty()) {
            return WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))
        }
        val cacheKey = "$base/$leaf"
        coverCache.get(cacheKey)?.let { (mime, bytes) ->
            return WebResourceResponse(
                mime, null, 200, "OK",
                mapOf("Cache-Control" to "public, max-age=3600", "Access-Control-Allow-Origin" to "*"),
                ByteArrayInputStream(bytes)
            )
        }
        return try {
            val conn = (URL("$base/api/cover/$leaf").openConnection() as HttpURLConnection).apply {
                connectTimeout = 5000
                readTimeout = 8000
                if (token.isNotBlank()) setRequestProperty("Authorization", "Bearer $token")
            }
            try {
                if (conn.responseCode in 200..299) {
                    val mime = conn.contentType?.substringBefore(";")?.trim()?.ifEmpty { "image/jpeg" } ?: "image/jpeg"
                    val bytes = conn.inputStream.use { it.readBytes() }
                    if (bytes.size in 64..(6 * 1024 * 1024)) {
                        coverCache.put(cacheKey, mime to bytes)
                    }
                    WebResourceResponse(
                        mime, null, 200, "OK",
                        mapOf("Cache-Control" to "public, max-age=3600", "Access-Control-Allow-Origin" to "*"),
                        ByteArrayInputStream(bytes)
                    )
                } else {
                    WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                }
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))
        }
    }

    override fun onDestroy() {
        try { unregisterReceiver(usbReceiver) } catch (_: Exception) {}
        if (serviceBound) {
            playbackService?.stateListener = null
            unbindService(serviceConn)
            serviceBound = false
        }
        webView.destroy()
        super.onDestroy()
    }
}
