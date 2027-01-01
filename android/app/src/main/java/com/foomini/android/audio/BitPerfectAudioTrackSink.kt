package com.foomini.android.audio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioMixerAttributes
import android.media.AudioTrack
import android.os.Build
import android.util.Log

/**
 * Android 14+ Official Bit-Perfect AudioTrack Output (`MIXER_BEHAVIOR_BIT_PERFECT`)
 * with seamless fallback to low-latency high-res AudioTrack (matching exact source sample rate & 16/24/32-bit PCM).
 */
class BitPerfectAudioTrackSink(private val context: Context) {

    companion object {
        private const val TAG = "FoominiBitPerfTrack"
    }

    private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private var audioTrack: AudioTrack? = null
    private var bitPerfectActive = false
    private var currentSampleRate = 44100
    private var currentBitDepth = 16
    private var inputBytesPerSample = 2
    private var trackEncoding = AudioFormat.ENCODING_PCM_16BIT
    private var volume = 1.0f

    fun isBitPerfectActive(): Boolean = bitPerfectActive
    fun getSampleRate(): Int = currentSampleRate
    fun getBitDepth(): Int = currentBitDepth

    fun isAndroid14BitPerfectSupportedOnUsb(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return false
        val usbDev = findUsbOutputDevice() ?: return false
        return try {
            audioManager.getSupportedMixerAttributes(usbDev)
                .any { it.mixerBehavior == AudioMixerAttributes.MIXER_BEHAVIOR_BIT_PERFECT }
        } catch (_: Exception) {
            false
        }
    }

    fun start(sampleRate: Int, channels: Int, bytesPerSample: Int, requestBitPerfect: Boolean): Boolean {
        stop()
        inputBytesPerSample = bytesPerSample
        val channelMask = if (channels <= 1) AudioFormat.CHANNEL_OUT_MONO else AudioFormat.CHANNEL_OUT_STEREO
        val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build()

        var chosenRate = sampleRate.coerceIn(8000, 384000)
        var chosenEncoding = when {
            bytesPerSample >= 4 && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> AudioFormat.ENCODING_PCM_32BIT
            bytesPerSample == 3 && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> AudioFormat.ENCODING_PCM_24BIT_PACKED
            bytesPerSample >= 3 -> AudioFormat.ENCODING_PCM_FLOAT
            else -> AudioFormat.ENCODING_PCM_16BIT
        }

        bitPerfectActive = false

        // Engage Android 14+ Official Bit-Perfect USB Mixer bypass when available!
        if (requestBitPerfect && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val usbDev = findUsbOutputDevice()
            if (usbDev != null) {
                try {
                    val supported = audioManager.getSupportedMixerAttributes(usbDev)
                        .filter { it.mixerBehavior == AudioMixerAttributes.MIXER_BEHAVIOR_BIT_PERFECT }
                    val exact = supported.firstOrNull {
                        it.format.sampleRate == chosenRate && it.format.encoding == chosenEncoding
                    } ?: supported.firstOrNull {
                        it.format.sampleRate == chosenRate
                    } ?: supported.firstOrNull()

                    if (exact != null) {
                        val applied = audioManager.setPreferredMixerAttributes(attrs, usbDev, exact)
                        if (applied) {
                            chosenRate = exact.format.sampleRate
                            chosenEncoding = exact.format.encoding
                            bitPerfectActive = true
                            Log.i(TAG, "Android 14+ MIXER_BEHAVIOR_BIT_PERFECT engaged: ${chosenRate}Hz enc=$chosenEncoding")
                        }
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "Bit-perfect mixer setup failed: ${e.message}")
                }
            }
        }

        // Build AudioTrack (fallback gracefully to 16-bit/48k if exotic rate rejected by device speaker)
        val built = tryBuildTrack(attrs, chosenRate, channelMask, chosenEncoding)
            ?: tryBuildTrack(attrs, chosenRate.coerceAtMost(192000), channelMask, AudioFormat.ENCODING_PCM_16BIT)
            ?: tryBuildTrack(attrs, 48000, channelMask, AudioFormat.ENCODING_PCM_16BIT)
            ?: return false

        audioTrack = built.first
        currentSampleRate = built.second
        trackEncoding = built.third
        currentBitDepth = when (trackEncoding) {
            AudioFormat.ENCODING_PCM_32BIT -> 32
            AudioFormat.ENCODING_PCM_24BIT_PACKED -> 24
            AudioFormat.ENCODING_PCM_FLOAT -> 24
            else -> 16
        }
        if (!bitPerfectActive) {
            audioTrack?.setVolume(volume)
        }
        audioTrack?.play()
        return true
    }

    private fun tryBuildTrack(
        attrs: AudioAttributes,
        rate: Int,
        chMask: Int,
        encoding: Int,
    ): Triple<AudioTrack, Int, Int>? {
        return try {
            val minBuf = AudioTrack.getMinBufferSize(rate, chMask, encoding)
            if (minBuf <= 0) return null
            val fmt = AudioFormat.Builder()
                .setSampleRate(rate)
                .setChannelMask(chMask)
                .setEncoding(encoding)
                .build()
            val track = AudioTrack.Builder()
                .setAudioAttributes(attrs)
                .setAudioFormat(fmt)
                .setBufferSizeInBytes(minBuf * 4)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .setPerformanceMode(
                    if (bitPerfectActive) AudioTrack.PERFORMANCE_MODE_NONE
                    else AudioTrack.PERFORMANCE_MODE_LOW_LATENCY
                )
                .build()
            if (track.state != AudioTrack.STATE_INITIALIZED) {
                track.release()
                return null
            }
            Triple(track, rate, encoding)
        } catch (_: Exception) {
            null
        }
    }

    fun writePcm(data: ByteArray, offset: Int, length: Int): Int {
        val tr = audioTrack ?: return 0
        if (length <= 0) return 0

        // Direct pass-through when input matches AudioTrack encoding
        val direct16 = inputBytesPerSample == 2 && trackEncoding == AudioFormat.ENCODING_PCM_16BIT
        val direct24 = inputBytesPerSample == 3 && trackEncoding == AudioFormat.ENCODING_PCM_24BIT_PACKED
        val direct32 = inputBytesPerSample == 4 && trackEncoding == AudioFormat.ENCODING_PCM_32BIT
        if (direct16 || direct24 || direct32) {
            return tr.write(data, offset, length, AudioTrack.WRITE_BLOCKING)
        }

        // Convert packed S24_3LE -> S32_LE or Float or S16_LE cleanly
        val samples = length / inputBytesPerSample
        return when (trackEncoding) {
            AudioFormat.ENCODING_PCM_32BIT -> {
                val out = ByteArray(samples * 4)
                for (i in 0 until samples) {
                    val s = offset + i * inputBytesPerSample
                    val d = i * 4
                    if (inputBytesPerSample == 3) {
                        out[d] = 0
                        out[d + 1] = data[s]
                        out[d + 2] = data[s + 1]
                        out[d + 3] = data[s + 2]
                    } else {
                        out[d] = 0; out[d + 1] = 0
                        out[d + 2] = data[s]; out[d + 3] = data[s + 1]
                    }
                }
                tr.write(out, 0, out.size, AudioTrack.WRITE_BLOCKING)
            }
            AudioFormat.ENCODING_PCM_FLOAT -> {
                val floats = FloatArray(samples)
                for (i in 0 until samples) {
                    val s = offset + i * inputBytesPerSample
                    floats[i] = if (inputBytesPerSample == 3) {
                        val v = (data[s].toInt() and 0xFF) or
                            ((data[s + 1].toInt() and 0xFF) shl 8) or
                            (data[s + 2].toInt() shl 16)
                        v / 8388608f
                    } else {
                        val v = (data[s].toInt() and 0xFF) or (data[s + 1].toInt() shl 8)
                        v / 32768f
                    }
                }
                tr.write(floats, 0, floats.size, AudioTrack.WRITE_BLOCKING) * inputBytesPerSample
            }
            else -> {
                // Downpack 24-bit/32-bit -> 16-bit fallback for phone speaker
                val out = ByteArray(samples * 2)
                for (i in 0 until samples) {
                    val s = offset + i * inputBytesPerSample
                    val d = i * 2
                    if (inputBytesPerSample == 3) {
                        out[d] = data[s + 1]
                        out[d + 1] = data[s + 2]
                    } else if (inputBytesPerSample == 4) {
                        out[d] = data[s + 2]
                        out[d + 1] = data[s + 3]
                    }
                }
                tr.write(out, 0, out.size, AudioTrack.WRITE_BLOCKING)
            }
        }
    }

    fun pause() {
        try { audioTrack?.pause() } catch (_: Exception) {}
    }

    fun resume() {
        try { audioTrack?.play() } catch (_: Exception) {}
    }

    fun flush() {
        try { audioTrack?.flush() } catch (_: Exception) {}
    }

    fun setVolume(vol01: Float) {
        volume = vol01.coerceIn(0f, 1f)
        if (!bitPerfectActive) {
            try { audioTrack?.setVolume(volume) } catch (_: Exception) {}
        }
    }

    fun getFramesPlayed(): Long {
        return try {
            (audioTrack?.playbackHeadPosition?.toLong() ?: 0L) and 0xFFFFFFFFL
        } catch (_: Exception) {
            0L
        }
    }

    fun stop() {
        try {
            audioTrack?.pause()
            audioTrack?.flush()
            audioTrack?.release()
        } catch (_: Exception) {}
        audioTrack = null

        if (bitPerfectActive && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val usbDev = findUsbOutputDevice()
            if (usbDev != null) {
                try {
                    val attrs = AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build()
                    audioManager.clearPreferredMixerAttributes(attrs, usbDev)
                } catch (_: Exception) {}
            }
        }
        bitPerfectActive = false
    }

    private fun findUsbOutputDevice(): AudioDeviceInfo? {
        return audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).firstOrNull {
            it.type == AudioDeviceInfo.TYPE_USB_DEVICE ||
                it.type == AudioDeviceInfo.TYPE_USB_HEADSET ||
                it.type == AudioDeviceInfo.TYPE_USB_ACCESSORY
        }
    }
}
