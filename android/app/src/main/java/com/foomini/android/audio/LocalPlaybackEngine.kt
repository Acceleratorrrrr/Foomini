package com.foomini.android.audio

import android.content.Context
import android.util.Log
import com.foomini.android.model.OutputRoute
import com.foomini.android.model.Track
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Unified Local Hi-Fi Playback Engine.
 * Routes audio seamlessly in priority order:
 *  1. USB UAC1/UAC2 Direct Hardware Exclusive (C++ usbdevfs ISO URBs, bypasses AudioFlinger 100%, supports DoP DSD64/128!)
 *  2. Android 14+ Official Bit-Perfect AudioMixerAttributes (MIXER_BEHAVIOR_BIT_PERFECT)
 *  3. Standard Low-Latency High-Res AudioTrack (phone speaker / Bluetooth / 3.5mm)
 */
class LocalPlaybackEngine(
    private val context: Context,
    val usbDac: UsbExclusiveDacManager,
    val audioTrackSink: BitPerfectAudioTrackSink,
) {
    companion object {
        private const val TAG = "FoominiLocalEngine"
    }

    @Volatile var routePreference: OutputRoute = OutputRoute.LOCAL_AUTO
    @Volatile var preferDopDsd: Boolean = true
    @Volatile var streamQuality: String = "auto" // "auto" | "flac" | "opus" | "wav"
    @Volatile var isRemoteRoute: Boolean = false
    @Volatile var accessToken: String = ""
    @Volatile var onTrackCompleted: (() -> Unit)? = null
    @Volatile var onOutputStatusChanged: (() -> Unit)? = null

    private val playGen = AtomicInteger(0)
    private val isPausedFlag = AtomicBoolean(false)
    private val isPlayingFlag = AtomicBoolean(false)
    private var workerThread: Thread? = null

    @Volatile private var activeSinkType: String = "IDLE" // "USB_UAC", "ANDROID_BITPERF", "AUDIOTRACK"
    @Volatile private var activeSampleRate: Int = 0
    @Volatile private var activeBitDepth: Int = 0
    @Volatile private var activeIsDop: Boolean = false
    @Volatile private var baseSeekSec: Double = 0.0
    @Volatile private var currentTrack: Track? = null
    @Volatile private var currentServerBase: String = ""

    fun isPlaying(): Boolean = isPlayingFlag.get() && !isPausedFlag.get()
    fun isPaused(): Boolean = isPlayingFlag.get() && isPausedFlag.get()
    fun getActiveSinkType(): String = activeSinkType
    fun getActiveSampleRate(): Int = activeSampleRate
    fun getActiveBitDepth(): Int = activeBitDepth
    fun isActiveDop(): Boolean = activeIsDop

    fun getPositionSec(): Double {
        if (!isPlayingFlag.get() || activeSampleRate <= 0) return baseSeekSec
        val frames = if (activeSinkType == "USB_UAC") usbDac.getFramesPlayed() else audioTrackSink.getFramesPlayed()
        return baseSeekSec + (frames.toDouble() / activeSampleRate.toDouble())
    }

    fun playTrack(track: Track, serverBaseUrl: String, startSec: Double = 0.0) {
        val gen = playGen.incrementAndGet()
        stopInternal(closeUsb = false)
        currentTrack = track
        currentServerBase = serverBaseUrl
        baseSeekSec = startSec.coerceAtLeast(0.0)
        isPausedFlag.set(false)
        isPlayingFlag.set(true)

        val t = Thread({
            runDecodeLoop(gen, track, serverBaseUrl, startSec)
        }, "FoominiDecode-$gen")
        t.priority = Thread.MAX_PRIORITY - 1
        workerThread = t
        t.start()
    }

    fun seekTo(sec: Double) {
        val tr = currentTrack ?: return
        playTrack(tr, currentServerBase, sec.coerceAtLeast(0.0))
    }

    fun pause() {
        if (!isPlayingFlag.get()) return
        isPausedFlag.set(true)
        if (activeSinkType == "USB_UAC") usbDac.setPaused(true)
        else audioTrackSink.pause()
        onOutputStatusChanged?.invoke()
    }

    fun resume() {
        if (!isPlayingFlag.get()) return
        isPausedFlag.set(false)
        if (activeSinkType == "USB_UAC") usbDac.setPaused(false)
        else audioTrackSink.resume()
        onOutputStatusChanged?.invoke()
    }

    fun setVolume(vol01: Float) {
        usbDac.setVolume(vol01)
        audioTrackSink.setVolume(vol01)
    }

    fun stop(releaseUsb: Boolean = false) {
        playGen.incrementAndGet()
        stopInternal(releaseUsb)
        currentTrack = null
        activeSinkType = "IDLE"
        isPlayingFlag.set(false)
        isPausedFlag.set(false)
        onOutputStatusChanged?.invoke()
    }

    private fun stopInternal(closeUsb: Boolean) {
        val prev = workerThread
        workerThread = null
        if (closeUsb) usbDac.closeDevice() else usbDac.stopStream()
        audioTrackSink.stop()
        if (prev != null && prev !== Thread.currentThread()) {
            try { prev.join(400) } catch (_: Exception) {}
        }
    }

    private fun runDecodeLoop(gen: Int, track: Track, serverBase: String, startSec: Double) {
        val cancelled = { playGen.get() != gen }
        val usbReady = (routePreference == OutputRoute.USB_EXCLUSIVE || routePreference == OutputRoute.LOCAL_AUTO)
            && usbDac.getPrimaryDacInfo()?.hasPermission == true
        val wantDop = track.isDsd && preferDopDsd && usbReady

        var usingUsb = false

        val onFormat: (AudioPcmFormat) -> Boolean = { fmt ->
            if (cancelled()) false
            else {
                usingUsb = false
                if (usbReady && usbDac.openAndStart(fmt.sampleRate, fmt.channels, fmt.bytesPerSample, fmt.isDop)) {
                    usingUsb = true
                    activeSinkType = "USB_UAC"
                    activeSampleRate = usbDac.getActiveSampleRate()
                    activeBitDepth = usbDac.getActiveBitDepth()
                    activeIsDop = usbDac.isActiveDop()
                    onOutputStatusChanged?.invoke()
                    true
                } else {
                    val reqBp = routePreference == OutputRoute.ANDROID_BITPERF || routePreference == OutputRoute.LOCAL_AUTO
                    val ok = audioTrackSink.start(fmt.sampleRate, fmt.channels, fmt.bytesPerSample, reqBp)
                    if (ok) {
                        activeSinkType = if (audioTrackSink.isBitPerfectActive()) "ANDROID_BITPERF" else "AUDIOTRACK"
                        activeSampleRate = audioTrackSink.getSampleRate()
                        activeBitDepth = audioTrackSink.getBitDepth()
                        activeIsDop = false
                        onOutputStatusChanged?.invoke()
                    }
                    ok
                }
            }
        }

        val onChunk: (ByteArray, Int, Int) -> Boolean = { buf, off, len ->
            var written = 0
            while (written < len && !cancelled()) {
                if (isPausedFlag.get()) {
                    try { Thread.sleep(20) } catch (_: Exception) {}
                    continue
                }
                val n = if (usingUsb) {
                    usbDac.writePcm(buf, off + written, len - written)
                } else {
                    audioTrackSink.writePcm(buf, off + written, len - written)
                }
                if (n > 0) {
                    written += n
                } else if (usingUsb) {
                    // Ring buffer full (~1.5s buffered), yield briefly to let USB ISO URBs drain
                    try { Thread.sleep(8) } catch (_: Exception) {}
                } else {
                    break
                }
            }
            !cancelled()
        }

        val finishedCleanly = try {
            if (track.isLocal) {
                AudioStreamDecoder.streamLocalFile(context, track, wantDop, startSec, cancelled, onFormat, onChunk)
            } else {
                val base = serverBase.trimEnd('/')
                val hdrs = if (accessToken.isNotBlank()) mapOf("Authorization" to "Bearer $accessToken") else emptyMap()
                val effQual = when (streamQuality.lowercase()) {
                    "opus" -> "opus"
                    "flac" -> "flac"
                    "wav" -> "wav"
                    else -> if (isRemoteRoute) "flac" else "wav"
                }

                if (wantDop) {
                    val dopUrl = "$base/api/stream/${track.id}.wav?mode=dop"
                    AudioStreamDecoder.streamHttpWavOrDop(dopUrl, true, startSec, cancelled, onFormat, onChunk, hdrs)
                } else if (effQual == "opus") {
                    val opusUrl = "$base/api/stream/${track.id}.ogg?mode=opus&bitrate=256"
                    val ok = AudioStreamDecoder.streamHttpViaMediaCodec(opusUrl, startSec, cancelled, onFormat, onChunk, hdrs)
                    if (!ok && !cancelled()) {
                        val wavUrl = "$base/api/stream/${track.id}.wav?mode=wav"
                        AudioStreamDecoder.streamHttpWavOrDop(wavUrl, false, startSec, cancelled, onFormat, onChunk, hdrs)
                    } else ok
                } else if (effQual == "flac") {
                    val flacUrl = "$base/api/stream/${track.id}.flac?mode=flac"
                    val ok = AudioStreamDecoder.streamHttpViaMediaCodec(flacUrl, startSec, cancelled, onFormat, onChunk, hdrs)
                    if (!ok && !cancelled()) {
                        val wavUrl = "$base/api/stream/${track.id}.wav?mode=wav"
                        AudioStreamDecoder.streamHttpWavOrDop(wavUrl, false, startSec, cancelled, onFormat, onChunk, hdrs)
                    } else ok
                } else {
                    val wavUrl = "$base/api/stream/${track.id}.wav?mode=wav"
                    AudioStreamDecoder.streamHttpWavOrDop(wavUrl, false, startSec, cancelled, onFormat, onChunk, hdrs)
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Playback decode error for ${track.title}: ${e.message}")
            false
        }

        // Wait for USB ring buffer to drain cleanly at end of track
        if (finishedCleanly && !cancelled() && usingUsb) {
            var drainWait = 0
            while (!cancelled() && usbDac.getBufferedBytes() > 4096 && drainWait < 200) {
                try { Thread.sleep(15) } catch (_: Exception) {}
                drainWait++
            }
        }

        if (finishedCleanly && !cancelled()) {
            isPlayingFlag.set(false)
            onTrackCompleted?.invoke()
        }
    }
}
