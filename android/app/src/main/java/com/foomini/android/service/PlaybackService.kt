package com.foomini.android.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Binder
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import com.foomini.android.MainActivity
import com.foomini.android.R
import com.foomini.android.audio.BitPerfectAudioTrackSink
import com.foomini.android.audio.LocalPlaybackEngine
import com.foomini.android.audio.UsbExclusiveDacManager
import com.foomini.android.dlna.DlnaCastManager
import com.foomini.android.dlna.LocalHttpFileServer
import com.foomini.android.model.DlnaRenderer
import com.foomini.android.model.OutputRoute
import com.foomini.android.model.Track
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import kotlin.random.Random

/**
 * Unified Foreground Playback & Casting Controller Service.
 * Owns:
 *  - LocalPlaybackEngine (USB UAC1/2 Hardware Exclusive -> Android 14 Bit-Perfect -> AudioTrack)
 *  - DlnaCastManager (HiFiMAN EF499 & UPnP/DLNA direct casting + Gapless SetNextAVTransportURI!)
 *  - MediaSessionCompat + Foreground Notification (lock-screen & screen-off playback persistence)
 */
class PlaybackService : Service() {

    companion object {
        private const val CHANNEL_ID = "foomini_playback"
        private const val NOTIF_ID = 4991
        const val ACTION_TOGGLE = "com.foomini.android.ACTION_TOGGLE"
        const val ACTION_NEXT = "com.foomini.android.ACTION_NEXT"
        const val ACTION_PREV = "com.foomini.android.ACTION_PREV"
        const val ACTION_STOP = "com.foomini.android.ACTION_STOP"
    }

    inner class LocalBinder : Binder() {
        fun getService(): PlaybackService = this@PlaybackService
    }

    private val binder = LocalBinder()
    private val ioExec = Executors.newSingleThreadExecutor()
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private var pollTask: ScheduledFuture<*>? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private lateinit var mediaSession: MediaSessionCompat

    lateinit var usbDac: UsbExclusiveDacManager
        private set
    lateinit var audioTrackSink: BitPerfectAudioTrackSink
        private set
    lateinit var localEngine: LocalPlaybackEngine
        private set
    lateinit var dlnaManager: DlnaCastManager
        private set
    lateinit var localHttpServer: LocalHttpFileServer
        private set

    @Volatile var serverBaseUrl: String = ""
    @Volatile var outputRoute: OutputRoute = OutputRoute.LOCAL_AUTO
    @Volatile var playMode: String = "order" // "order" | "shuffle" | "repeat_one"
    @Volatile var volume0To100: Int = 100
    @Volatile var stateListener: ((JSONObject) -> Unit)? = null

    private val queueLock = Any()
    private var queue: List<Track> = emptyList()
    private var currentIndex: Int = -1
    @Volatile private var dlnaState: String = "STOPPED"
    @Volatile private var dlnaPosSec: Double = 0.0
    @Volatile private var dlnaDurSec: Double = 0.0
    @Volatile private var dlnaNextQueuedTrackId: String = ""
    @Volatile private var dlnaSawPlayingForTrackId: String = ""

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()

        usbDac = UsbExclusiveDacManager(this)
        audioTrackSink = BitPerfectAudioTrackSink(this)
        localEngine = LocalPlaybackEngine(this, usbDac, audioTrackSink)
        dlnaManager = DlnaCastManager(this)
        localHttpServer = LocalHttpFileServer(this)

        localEngine.onTrackCompleted = {
            ioExec.execute { next(autoAdvance = true) }
        }
        localEngine.onOutputStatusChanged = {
            emitState()
            updateNotification()
        }

        val pm = getSystemService(POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Foomini::AudioWakeLock").apply {
            setReferenceCounted(false)
        }

        mediaSession = MediaSessionCompat(this, "FoominiMediaSession").apply {
            setCallback(object : MediaSessionCompat.Callback() {
                override fun onPlay() { ioExec.execute { resume() } }
                override fun onPause() { ioExec.execute { pause() } }
                override fun onSkipToNext() { ioExec.execute { next(false) } }
                override fun onSkipToPrevious() { ioExec.execute { previous() } }
                override fun onStop() { ioExec.execute { stopAll() } }
                override fun onSeekTo(pos: Long) { ioExec.execute { seekTo(pos / 1000.0) } }
            })
            isActive = true
        }

        pollTask = scheduler.scheduleAtFixedRate({ tickStatePoll() }, 400, 450, TimeUnit.MILLISECONDS)
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_TOGGLE -> ioExec.execute { togglePlayPause() }
            ACTION_NEXT -> ioExec.execute { next(false) }
            ACTION_PREV -> ioExec.execute { previous() }
            ACTION_STOP -> ioExec.execute { stopAll() }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        pollTask?.cancel(true)
        localEngine.stop(releaseUsb = true)
        dlnaManager.activeRenderer?.let { r -> ioExec.execute { dlnaManager.stop(r) } }
        localHttpServer.stop()
        mediaSession.release()
        try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (_: Exception) {}
        scheduler.shutdownNow()
        ioExec.shutdownNow()
        super.onDestroy()
    }

    fun setQueueAndPlay(tracks: List<Track>, startIdx: Int, serverUrl: String) {
        if (serverUrl.isNotEmpty()) serverBaseUrl = serverUrl
        synchronized(queueLock) {
            queue = tracks
            currentIndex = startIdx.coerceIn(0, (tracks.size - 1).coerceAtLeast(0))
        }
        ioExec.execute { startCurrentTrack(0.0) }
    }

    fun playIndex(idx: Int) {
        synchronized(queueLock) {
            if (idx !in queue.indices) return
            currentIndex = idx
        }
        ioExec.execute { startCurrentTrack(0.0) }
    }

    fun getCurrentTrack(): Track? = synchronized(queueLock) { queue.getOrNull(currentIndex) }

    fun togglePlayPause() {
        if (outputRoute == OutputRoute.DLNA_CAST) {
            val r = dlnaManager.activeRenderer ?: return
            if (dlnaState == "PLAYING") {
                if (dlnaManager.pause(r)) dlnaState = "PAUSED_PLAYBACK"
            } else if (dlnaState == "PAUSED_PLAYBACK") {
                if (dlnaManager.resume(r)) dlnaState = "PLAYING"
            } else {
                startCurrentTrack(0.0)
                return
            }
        } else {
            when {
                localEngine.isPlaying() -> localEngine.pause()
                localEngine.isPaused() -> localEngine.resume()
                else -> startCurrentTrack(0.0)
            }
        }
        emitState()
        updateNotification()
    }

    fun pause() {
        if (outputRoute == OutputRoute.DLNA_CAST) {
            dlnaManager.activeRenderer?.let { if (dlnaManager.pause(it)) dlnaState = "PAUSED_PLAYBACK" }
        } else {
            localEngine.pause()
        }
        emitState()
        updateNotification()
    }

    fun resume() {
        if (outputRoute == OutputRoute.DLNA_CAST) {
            dlnaManager.activeRenderer?.let { if (dlnaManager.resume(it)) dlnaState = "PLAYING" }
        } else {
            localEngine.resume()
        }
        emitState()
        updateNotification()
    }

    fun stopAll() {
        localEngine.stop(releaseUsb = false)
        dlnaManager.activeRenderer?.let { dlnaManager.stop(it) }
        dlnaState = "STOPPED"
        dlnaPosSec = 0.0
        try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (_: Exception) {}
        stopForeground(STOP_FOREGROUND_REMOVE)
        emitState()
    }

    fun seekTo(sec: Double) {
        val target = sec.coerceAtLeast(0.0)
        if (outputRoute == OutputRoute.DLNA_CAST) {
            dlnaManager.activeRenderer?.let {
                dlnaManager.seek(it, target)
                dlnaPosSec = target
            }
        } else {
            localEngine.seekTo(target)
        }
        emitState()
    }

    fun next(autoAdvance: Boolean) {
        val nextIdx = synchronized(queueLock) {
            if (queue.isEmpty()) return
            when {
                autoAdvance && playMode == "repeat_one" -> currentIndex
                playMode == "shuffle" && queue.size > 1 -> {
                    var pick = Random.nextInt(queue.size)
                    if (pick == currentIndex) pick = (pick + 1) % queue.size
                    pick
                }
                else -> (currentIndex + 1) % queue.size
            }
        }
        synchronized(queueLock) { currentIndex = nextIdx }
        startCurrentTrack(0.0)
    }

    fun previous() {
        val curPos = getEffectivePositionSec()
        if (curPos > 4.0) {
            seekTo(0.0)
            return
        }
        synchronized(queueLock) {
            if (queue.isEmpty()) return
            currentIndex = if (currentIndex <= 0) queue.size - 1 else currentIndex - 1
        }
        startCurrentTrack(0.0)
    }

    fun setVolume(vol: Int) {
        volume0To100 = vol.coerceIn(0, 100)
        if (outputRoute == OutputRoute.DLNA_CAST) {
            dlnaManager.activeRenderer?.let { dlnaManager.setVolume(it, volume0To100) }
        } else {
            localEngine.setVolume(volume0To100 / 100f)
        }
        emitState()
    }

    fun selectOutputRoute(route: OutputRoute, dlnaDeviceId: String? = null) {
        ioExec.execute {
            val wasPlaying = isEffectivelyPlaying()
            val pos = getEffectivePositionSec()

            // Stop previous route cleanly
            if (outputRoute == OutputRoute.DLNA_CAST && route != OutputRoute.DLNA_CAST) {
                dlnaManager.activeRenderer?.let { dlnaManager.stop(it) }
                dlnaManager.activeRenderer = null
                dlnaState = "STOPPED"
            }
            if (outputRoute != OutputRoute.DLNA_CAST && route == OutputRoute.DLNA_CAST) {
                localEngine.stop(releaseUsb = false)
            }

            if (route == OutputRoute.DLNA_CAST && !dlnaDeviceId.isNullOrEmpty()) {
                val dev = dlnaManager.getDeviceById(dlnaDeviceId)
                if (dev != null) {
                    dlnaManager.activeRenderer = dev
                    outputRoute = OutputRoute.DLNA_CAST
                }
            } else {
                outputRoute = route
                localEngine.routePreference = route
            }

            emitState()
            if (wasPlaying && getCurrentTrack() != null) {
                startCurrentTrack(pos)
            }
        }
    }

    fun setUsbOptions(fixedBitPerfect: Boolean, preferDop: Boolean) {
        usbDac.fixedBitPerfectVolume = fixedBitPerfect
        localEngine.preferDopDsd = preferDop
        emitState()
    }

    fun setDlnaOptions(preferDsdDirect: Boolean, gapless: Boolean) {
        dlnaManager.preferDsdDirectOnDlna = preferDsdDirect
        dlnaManager.enableGapless = gapless
        emitState()
    }

    fun setStreamOptions(quality: String, isRemote: Boolean, accessToken: String) {
        localEngine.streamQuality = quality.ifBlank { "auto" }
        localEngine.isRemoteRoute = isRemote
        localEngine.accessToken = accessToken
    }

    fun onUsbPermissionGranted() {
        ioExec.execute {
            emitState()
            if (outputRoute != OutputRoute.DLNA_CAST && localEngine.isPlaying() && localEngine.getActiveSinkType() != "USB_UAC") {
                val pos = localEngine.getPositionSec()
                startCurrentTrack(pos)
            }
        }
    }

    fun onUsbDetached() {
        ioExec.execute {
            val wasUsb = localEngine.getActiveSinkType() == "USB_UAC"
            usbDac.closeDevice()
            if (wasUsb) {
                localEngine.stop(releaseUsb = true)
            }
            emitState()
            updateNotification()
        }
    }

    private fun startCurrentTrack(startSec: Double) {
        val track = getCurrentTrack() ?: return
        acquireWakeAndForeground(track)
        dlnaNextQueuedTrackId = ""
        dlnaSawPlayingForTrackId = ""

        if (outputRoute == OutputRoute.DLNA_CAST) {
            localEngine.stop(releaseUsb = false)
            val r = dlnaManager.activeRenderer
            if (r == null) {
                outputRoute = OutputRoute.LOCAL_AUTO
            } else {
                dlnaState = "TRANSITIONING"
                dlnaPosSec = startSec
                dlnaDurSec = track.duration
                emitState()
                val ok = dlnaManager.playTrack(r, track, serverBaseUrl, localHttpServer)
                if (ok) {
                    dlnaState = "PLAYING"
                    dlnaSawPlayingForTrackId = track.id
                    if (startSec > 2.0) dlnaManager.seek(r, startSec)
                } else {
                    dlnaState = "STOPPED"
                }
                emitState()
                updateNotification()
                return
            }
        }

        localEngine.routePreference = outputRoute
        localEngine.playTrack(track, serverBaseUrl, startSec)
        emitState()
        updateNotification()
    }

    private fun tickStatePoll() {
        val tr = getCurrentTrack()
        if (outputRoute == OutputRoute.DLNA_CAST && dlnaManager.activeRenderer != null && tr != null) {
            val r = dlnaManager.activeRenderer!!
            val st = dlnaManager.getStatus(r)
            dlnaState = st.transportState
            if (st.positionSec > 0 || st.transportState == "PLAYING") dlnaPosSec = st.positionSec
            if (st.durationSec > 0) dlnaDurSec = st.durationSec
            if (st.volume in 0..100) volume0To100 = st.volume

            if (st.transportState == "PLAYING") {
                dlnaSawPlayingForTrackId = tr.id
                // Gapless pre-queue next track once past 50% of current track!
                val dur = if (dlnaDurSec > 0) dlnaDurSec else tr.duration
                if (dur > 10 && dlnaPosSec > dur * 0.5 && dlnaNextQueuedTrackId != tr.id) {
                    val nxt = peekNextTrack()
                    if (nxt != null) {
                        dlnaNextQueuedTrackId = tr.id
                        ioExec.execute { dlnaManager.setNextTrackGapless(r, nxt, serverBaseUrl, localHttpServer) }
                    }
                }
            } else if (st.transportState == "STOPPED" && dlnaSawPlayingForTrackId == tr.id) {
                val dur = if (dlnaDurSec > 0) dlnaDurSec else tr.duration
                if (dur <= 0 || dlnaPosSec >= dur - 4.0) {
                    dlnaSawPlayingForTrackId = ""
                    ioExec.execute { next(autoAdvance = true) }
                }
            }
            emitState()
        } else if (localEngine.isPlaying()) {
            emitState()
        }
    }

    private fun peekNextTrack(): Track? = synchronized(queueLock) {
        if (queue.isEmpty()) return null
        if (playMode == "repeat_one") return queue.getOrNull(currentIndex)
        if (playMode == "shuffle") return null // shuffle picks on completion
        return queue.getOrNull((currentIndex + 1) % queue.size)
    }

    private fun isEffectivelyPlaying(): Boolean =
        if (outputRoute == OutputRoute.DLNA_CAST) dlnaState == "PLAYING" || dlnaState == "TRANSITIONING"
        else localEngine.isPlaying()

    private fun getEffectivePositionSec(): Double =
        if (outputRoute == OutputRoute.DLNA_CAST) dlnaPosSec else localEngine.getPositionSec()

    fun buildStateJson(): JSONObject {
        val tr = getCurrentTrack()
        val playing = isEffectivelyPlaying()
        val paused = if (outputRoute == OutputRoute.DLNA_CAST) dlnaState == "PAUSED_PLAYBACK" else localEngine.isPaused()
        val pos = getEffectivePositionSec()
        val dur = if (outputRoute == OutputRoute.DLNA_CAST && dlnaDurSec > 0) dlnaDurSec else (tr?.duration ?: 0.0)
        val dac = usbDac.getPrimaryDacInfo()

        val activeLabel = when {
            outputRoute == OutputRoute.DLNA_CAST && dlnaManager.activeRenderer != null ->
                "DLNA · ${dlnaManager.activeRenderer!!.friendlyName}"
            localEngine.getActiveSinkType() == "USB_UAC" -> {
                val srK = if (localEngine.isActiveDop()) "DSD DoP" else formatSr(localEngine.getActiveSampleRate())
                val bd = if (localEngine.isActiveDop()) "1-bit" else "${localEngine.getActiveBitDepth()}bit"
                "USB 硬件独占 · $srK / $bd"
            }
            localEngine.getActiveSinkType() == "ANDROID_BITPERF" ->
                "原生 Bit-Perfect · ${formatSr(localEngine.getActiveSampleRate())} / ${localEngine.getActiveBitDepth()}bit"
            dac != null && !dac.hasPermission -> "检测到 USB DAC（待授权独占）"
            dac != null -> "USB 独占就绪 · ${dac.productName}"
            else -> "本机直出"
        }

        return JSONObject().apply {
            put("playing", playing)
            put("paused", paused)
            put("state", if (playing) "playing" else if (paused) "paused" else "stopped")
            put("position", pos)
            put("duration", dur)
            put("volume", volume0To100)
            put("playMode", playMode)
            put("outputRoute", outputRoute.name)
            put("activeSink", localEngine.getActiveSinkType())
            put("activeSampleRate", if (outputRoute == OutputRoute.DLNA_CAST) (tr?.sampleRate ?: 0) else localEngine.getActiveSampleRate())
            put("activeBitDepth", if (outputRoute == OutputRoute.DLNA_CAST) (tr?.bitDepth ?: 0) else localEngine.getActiveBitDepth())
            put("activeIsDop", localEngine.isActiveDop())
            put("outputBadge", activeLabel)
            put("usbFixedVolume", usbDac.fixedBitPerfectVolume)
            put("usbPreferDop", localEngine.preferDopDsd)
            put("android14BitPerfect", audioTrackSink.isAndroid14BitPerfectSupportedOnUsb())
            put("dlnaPreferDsd", dlnaManager.preferDsdDirectOnDlna)
            put("dlnaGapless", dlnaManager.enableGapless)
            put("usbDac", dac?.toJson() ?: JSONObject.NULL)
            put("activeDlna", dlnaManager.activeRenderer?.toJson() ?: JSONObject.NULL)
            put("track", tr?.toJson() ?: JSONObject.NULL)
            put("queueIndex", currentIndex)
            put("queueSize", synchronized(queueLock) { queue.size })
        }
    }

    fun getQueueJson(): JSONArray {
        val arr = JSONArray()
        synchronized(queueLock) {
            for (t in queue) arr.put(t.toJson())
        }
        return arr
    }

    private fun emitState() {
        try { stateListener?.invoke(buildStateJson()) } catch (_: Exception) {}
    }

    private fun acquireWakeAndForeground(track: Track) {
        try {
            if (wakeLock?.isHeld == false) wakeLock?.acquire(4 * 60 * 60 * 1000L)
        } catch (_: Exception) {}
        try {
            startForeground(NOTIF_ID, buildNotification(track))
        } catch (_: Exception) {}
    }

    private fun updateNotification() {
        val tr = getCurrentTrack() ?: return
        val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        try { nm.notify(NOTIF_ID, buildNotification(tr)) } catch (_: Exception) {}

        val pbState = PlaybackStateCompat.Builder()
            .setActions(
                PlaybackStateCompat.ACTION_PLAY or PlaybackStateCompat.ACTION_PAUSE or
                    PlaybackStateCompat.ACTION_PLAY_PAUSE or PlaybackStateCompat.ACTION_SKIP_TO_NEXT or
                    PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS or PlaybackStateCompat.ACTION_SEEK_TO or
                    PlaybackStateCompat.ACTION_STOP
            )
            .setState(
                if (isEffectivelyPlaying()) PlaybackStateCompat.STATE_PLAYING else PlaybackStateCompat.STATE_PAUSED,
                (getEffectivePositionSec() * 1000).toLong(),
                1f
            ).build()
        mediaSession.setPlaybackState(pbState)
        mediaSession.setMetadata(
            MediaMetadataCompat.Builder()
                .putString(MediaMetadataCompat.METADATA_KEY_TITLE, tr.title)
                .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, tr.artist)
                .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, tr.album)
                .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, (tr.duration * 1000).toLong())
                .build()
        )
    }

    private fun buildNotification(track: Track): Notification {
        val openIntent = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        fun svcIntent(action: String, req: Int) = PendingIntent.getService(
            this, req, Intent(this, PlaybackService::class.java).setAction(action),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val playing = isEffectivelyPlaying()
        val sub = if (outputRoute == OutputRoute.DLNA_CAST && dlnaManager.activeRenderer != null) {
            "投放中 · ${dlnaManager.activeRenderer!!.friendlyName}"
        } else if (localEngine.getActiveSinkType() == "USB_UAC") {
            "USB 硬件独占直通"
        } else {
            track.artist
        }

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(track.title)
            .setContentText(sub)
            .setContentIntent(openIntent)
            .setOngoing(playing)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .addAction(android.R.drawable.ic_media_previous, "上一曲", svcIntent(ACTION_PREV, 1))
            .addAction(
                if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
                if (playing) "暂停" else "播放",
                svcIntent(ACTION_TOGGLE, 2)
            )
            .addAction(android.R.drawable.ic_media_next, "下一曲", svcIntent(ACTION_NEXT, 3))
            .setStyle(
                androidx.media.app.NotificationCompat.MediaStyle()
                    .setMediaSession(mediaSession.sessionToken)
                    .setShowActionsInCompactView(0, 1, 2)
            )
            .build()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(CHANNEL_ID, "Foomini 播放与投放", NotificationManager.IMPORTANCE_LOW).apply {
                description = "保持高解析 USB 独占输出与 DLNA 远程投放后台稳定运行"
                setShowBadge(false)
            }
            (getSystemService(NOTIFICATION_SERVICE) as NotificationManager).createNotificationChannel(ch)
        }
    }

    private fun formatSr(sr: Int): String = when {
        sr >= 1000000 -> String.format("%.1fMHz", sr / 1000000.0)
        sr >= 1000 -> {
            val khz = sr / 1000.0
            if (khz % 1.0 == 0.0) "${khz.toInt()}kHz" else String.format("%.1fkHz", khz)
        }
        else -> "${sr}Hz"
    }
}
