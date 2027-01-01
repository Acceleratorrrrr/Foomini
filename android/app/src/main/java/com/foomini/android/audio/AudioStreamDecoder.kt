package com.foomini.android.audio

import android.content.Context
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import android.os.Build
import android.util.Log
import com.foomini.android.model.Track
import java.io.BufferedInputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.roundToLong

data class AudioPcmFormat(
    val sampleRate: Int,
    val channels: Int,
    val bytesPerSample: Int, // 2=S16_LE, 3=S24_3LE (or DoP!), 4=S32_LE
    val isDop: Boolean,
    val totalDataBytes: Long,
    val dataStartOffset: Long,
)

/**
 * Lossless Bit-Perfect Audio Stream Decoder:
 *  - Network tracks from PC Foomini Cast Server: streams lossless WAV (16/24-bit PCM) OR bit-exact DoP WAV (DSD64/DSD128!)
 *    with instant HTTP 206 Range seeking!
 *  - Phone-local files: direct bit-perfect WAV reader, native DSF->DoP packer, and MediaExtractor/MediaCodec lossless decoder
 *    preserving full sample rate & 16/24/32-bit PCM!
 */
object AudioStreamDecoder {
    private const val TAG = "FoominiDecoder"

    private val BIT_REV = ByteArray(256) { i ->
        var b = i
        var r = 0
        repeat(8) { r = (r shl 1) or (b and 1); b = b shr 1 }
        r.toByte()
    }

    fun streamHttpWavOrDop(
        urlStr: String,
        isDop: Boolean,
        seekSec: Double,
        isCancelled: () -> Boolean,
        onFormatReady: (AudioPcmFormat) -> Boolean,
        onPcmChunk: (ByteArray, Int, Int) -> Boolean,
        headers: Map<String, String> = emptyMap(),
    ): Boolean {
        // 1. Fetch header (first 4 KB) to parse RIFF WAV sampleRate / channels / bitDepth / dataOffset
        val hdr = probeHttpWavHeader(urlStr, isDop, headers) ?: return false
        if (!onFormatReady(hdr)) return false

        val frameBytes = hdr.channels * hdr.bytesPerSample
        val seekFrames = (seekSec.coerceAtLeast(0.0) * hdr.sampleRate).roundToLong()
        val byteOffset = hdr.dataStartOffset + (seekFrames * frameBytes)
        val expectedEnd = if (hdr.totalDataBytes > 0) hdr.dataStartOffset + hdr.totalDataBytes else -1L
        var currentOffset = if (expectedEnd > 0) {
            byteOffset.coerceIn(hdr.dataStartOffset, expectedEnd)
        } else {
            byteOffset
        }

        // Resilient HTTP Range streaming with automatic reconnect (handles 4G/5G handoff & EasyTier transient drops!)
        var consecutiveErrors = 0
        val maxRetries = 3
        val buf = ByteArray(32768)
        var carry = 0

        while (!isCancelled()) {
            if (expectedEnd > 0 && currentOffset >= expectedEnd) return true
            var conn: HttpURLConnection? = null
            try {
                conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 8000
                    readTimeout = 20000
                    setRequestProperty("Range", "bytes=$currentOffset-")
                    for ((k, v) in headers) if (v.isNotBlank()) setRequestProperty(k, v)
                    connect()
                }
                val code = conn.responseCode
                if (code == 416) return true // Reached EOF
                if (code !in 200..299) {
                    consecutiveErrors++
                    if (consecutiveErrors > maxRetries) return false
                    try { Thread.sleep(350L * consecutiveErrors) } catch (_: Exception) {}
                    continue
                }
                val stream = BufferedInputStream(conn.inputStream, 65536)
                if (code == 200 && currentOffset > 0) {
                    skipFully(stream, currentOffset)
                }

                var gotAnyThisConn = false
                while (!isCancelled()) {
                    val n = stream.read(buf, carry, buf.size - carry)
                    if (n <= 0) break
                    gotAnyThisConn = true
                    consecutiveErrors = 0
                    currentOffset += n
                    val total = carry + n
                    val aligned = (total / frameBytes) * frameBytes
                    if (aligned > 0) {
                        if (!onPcmChunk(buf, 0, aligned)) return false
                    }
                    carry = total - aligned
                    if (carry > 0) System.arraycopy(buf, aligned, buf, 0, carry)
                }

                if (isCancelled()) return false
                // Normal EOF if unknown length or within 1KB of expected data end
                if (expectedEnd <= 0 || currentOffset >= expectedEnd - 1024L) {
                    return true
                }
                // Premature drop before expected EOF -> retry via HTTP Range!
                consecutiveErrors = if (gotAnyThisConn) 1 else consecutiveErrors + 1
                if (consecutiveErrors > maxRetries) return false
                Log.w(TAG, "Stream dropped at $currentOffset/$expectedEnd, retrying ($consecutiveErrors/$maxRetries)...")
                try { Thread.sleep(350L * consecutiveErrors) } catch (_: Exception) {}
            } catch (e: Exception) {
                if (isCancelled()) return false
                consecutiveErrors++
                Log.w(TAG, "HTTP WAV stream error ($consecutiveErrors/$maxRetries): ${e.message}")
                if (consecutiveErrors > maxRetries) return false
                try { Thread.sleep(400L * consecutiveErrors) } catch (_: Exception) {}
            } finally {
                conn?.disconnect()
            }
        }
        return false
    }

    /**
     * Streams compressed lossless FLAC or bandwidth-saving Ogg/Opus directly over HTTP (via MediaExtractor + MediaCodec)
     * with full HTTP Range seeking & 24-bit PCM preservation for remote 4G/5G / EasyTier playback!
     */
    fun streamHttpViaMediaCodec(
        urlStr: String,
        seekSec: Double,
        isCancelled: () -> Boolean,
        onFormatReady: (AudioPcmFormat) -> Boolean,
        onPcmChunk: (ByteArray, Int, Int) -> Boolean,
        headers: Map<String, String> = emptyMap(),
    ): Boolean {
        val extractor = MediaExtractor()
        var codec: MediaCodec? = null
        return try {
            extractor.setDataSource(urlStr, headers)
            var trackIdx = -1
            var trackFmt: MediaFormat? = null
            for (i in 0 until extractor.trackCount) {
                val f = extractor.getTrackFormat(i)
                val mime = f.getString(MediaFormat.KEY_MIME) ?: ""
                if (mime.startsWith("audio/")) {
                    trackIdx = i
                    trackFmt = f
                    break
                }
            }
            if (trackIdx < 0 || trackFmt == null) return false
            extractor.selectTrack(trackIdx)
            if (seekSec > 0.1) {
                extractor.seekTo((seekSec * 1_000_000.0).roundToLong(), MediaExtractor.SEEK_TO_CLOSEST_SYNC)
            }

            val mime = trackFmt.getString(MediaFormat.KEY_MIME)!!
            codec = MediaCodec.createDecoderByType(mime)
            codec.configure(trackFmt, null, null, 0)
            codec.start()

            var formatNotified = false
            var sawInputEos = false
            var sawOutputEos = false
            val info = MediaCodec.BufferInfo()

            while (!sawOutputEos && !isCancelled()) {
                if (!sawInputEos) {
                    val inIdx = codec.dequeueInputBuffer(15_000)
                    if (inIdx >= 0) {
                        val inBuf = codec.getInputBuffer(inIdx)!!
                        val sz = extractor.readSampleData(inBuf, 0)
                        if (sz < 0) {
                            codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                            sawInputEos = true
                        } else {
                            codec.queueInputBuffer(inIdx, 0, sz, extractor.sampleTime, 0)
                            extractor.advance()
                        }
                    }
                }

                val outIdx = codec.dequeueOutputBuffer(info, 15_000)
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    val of = codec.outputFormat
                    val sr = of.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                    val ch = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                    val enc = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && of.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
                        of.getInteger(MediaFormat.KEY_PCM_ENCODING)
                    } else AudioFormat.ENCODING_PCM_16BIT
                    val bps = when (enc) {
                        AudioFormat.ENCODING_PCM_24BIT_PACKED -> 3
                        AudioFormat.ENCODING_PCM_32BIT -> 4
                        else -> 2
                    }
                    if (!formatNotified) {
                        formatNotified = true
                        if (!onFormatReady(AudioPcmFormat(sr, ch, bps, false, 0L, 0L))) return false
                    }
                } else if (outIdx >= 0) {
                    if (!formatNotified) {
                        val sr = trackFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                        val ch = trackFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                        formatNotified = true
                        if (!onFormatReady(AudioPcmFormat(sr, ch, 2, false, 0L, 0L))) return false
                    }
                    if (info.size > 0) {
                        val outBuf = codec.getOutputBuffer(outIdx)!!
                        outBuf.position(info.offset)
                        val arr = ByteArray(info.size)
                        outBuf.get(arr)
                        if (!onPcmChunk(arr, 0, arr.size)) {
                            codec.releaseOutputBuffer(outIdx, false)
                            return false
                        }
                    }
                    codec.releaseOutputBuffer(outIdx, false)
                    if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) sawOutputEos = true
                }
            }
            sawOutputEos
        } catch (e: Exception) {
            Log.e(TAG, "HTTP MediaCodec decode failed for $urlStr: ${e.message}")
            false
        } finally {
            try { codec?.stop(); codec?.release() } catch (_: Exception) {}
            try { extractor.release() } catch (_: Exception) {}
        }
    }

    private fun probeHttpWavHeader(urlStr: String, isDop: Boolean, headers: Map<String, String> = emptyMap()): AudioPcmFormat? {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            connectTimeout = 8000
            readTimeout = 45000 // First CUE slice FFmpeg extraction on PC/NAS takes ~1-2s
            setRequestProperty("Range", "bytes=0-4095")
            for ((k, v) in headers) if (v.isNotBlank()) setRequestProperty(k, v)
            connect()
        }
        return try {
            if (conn.responseCode !in 200..299) return null
            val bytes = ByteArray(4096)
            val inp = conn.inputStream
            var got = 0
            while (got < bytes.size) {
                val n = inp.read(bytes, got, bytes.size - got)
                if (n <= 0) break
                got += n
            }
            parseWavHeader(bytes, got, isDop)
        } finally {
            conn.disconnect()
        }
    }

    fun parseWavHeader(bytes: ByteArray, len: Int, isDop: Boolean): AudioPcmFormat? {
        if (len < 44) return null
        if (bytes[0] != 'R'.code.toByte() || bytes[1] != 'I'.code.toByte() ||
            bytes[2] != 'F'.code.toByte() || bytes[3] != 'F'.code.toByte()
        ) return null
        var sr = 44100
        var ch = 2
        var bits = 16
        var pos = 12
        while (pos + 8 <= len) {
            val id = String(bytes, pos, 4, Charsets.US_ASCII)
            val sz = ByteBuffer.wrap(bytes, pos + 4, 4).order(ByteOrder.LITTLE_ENDIAN).int.toLong() and 0xFFFFFFFFL
            pos += 8
            if (id == "fmt " && pos + 16 <= len) {
                val bb = ByteBuffer.wrap(bytes, pos, 16).order(ByteOrder.LITTLE_ENDIAN)
                bb.short // formatTag
                ch = bb.short.toInt() and 0xFFFF
                sr = bb.int
                bb.int // byteRate
                bb.short // blockAlign
                bits = bb.short.toInt() and 0xFFFF
            } else if (id == "data") {
                val bps = (bits / 8).coerceIn(2, 4)
                return AudioPcmFormat(
                    sampleRate = sr,
                    channels = ch.coerceIn(1, 8),
                    bytesPerSample = bps,
                    isDop = isDop,
                    totalDataBytes = sz,
                    dataStartOffset = pos.toLong(),
                )
            }
            pos += (sz + (sz and 1L)).toInt()
        }
        return null
    }

    /**
     * Plays a phone-local audio file (WAV direct, DSF -> bit-exact DoP, or FLAC/MP3/M4A/OGG via MediaCodec).
     */
    fun streamLocalFile(
        context: Context,
        track: Track,
        allowDop: Boolean,
        seekSec: Double,
        isCancelled: () -> Boolean,
        onFormatReady: (AudioPcmFormat) -> Boolean,
        onPcmChunk: (ByteArray, Int, Int) -> Boolean,
    ): Boolean {
        val uri = Uri.parse(track.localUri)
        val ext = track.ext.lowercase()

        if (ext == "wav" || ext == "wave") {
            return streamLocalWav(context, uri, seekSec, isCancelled, onFormatReady, onPcmChunk)
        }
        if (ext == "dsf" && allowDop) {
            return streamLocalDsfAsDop(context, uri, seekSec, isCancelled, onFormatReady, onPcmChunk)
        }
        return streamLocalViaMediaCodec(context, uri, seekSec, isCancelled, onFormatReady, onPcmChunk)
    }

    private fun streamLocalWav(
        context: Context,
        uri: Uri,
        seekSec: Double,
        isCancelled: () -> Boolean,
        onFormatReady: (AudioPcmFormat) -> Boolean,
        onPcmChunk: (ByteArray, Int, Int) -> Boolean,
    ): Boolean {
        val inp = context.contentResolver.openInputStream(uri) ?: return false
        inp.use { raw ->
            val bis = BufferedInputStream(raw, 65536)
            bis.mark(4096)
            val hdrBytes = ByteArray(4096)
            val got = bis.read(hdrBytes)
            val fmt = parseWavHeader(hdrBytes, got, false) ?: return false
            if (!onFormatReady(fmt)) return false
            bis.reset()

            val frameBytes = fmt.channels * fmt.bytesPerSample
            val skipBytes = fmt.dataStartOffset + (seekSec.coerceAtLeast(0.0) * fmt.sampleRate).roundToLong() * frameBytes
            skipFully(bis, skipBytes)

            val buf = ByteArray(32768)
            var carry = 0
            while (!isCancelled()) {
                val n = bis.read(buf, carry, buf.size - carry)
                if (n <= 0) break
                val total = carry + n
                val aligned = (total / frameBytes) * frameBytes
                if (aligned > 0 && !onPcmChunk(buf, 0, aligned)) return false
                carry = total - aligned
                if (carry > 0) System.arraycopy(buf, aligned, buf, 0, carry)
            }
            return true
        }
    }

    private fun streamLocalDsfAsDop(
        context: Context,
        uri: Uri,
        seekSec: Double,
        isCancelled: () -> Boolean,
        onFormatReady: (AudioPcmFormat) -> Boolean,
        onPcmChunk: (ByteArray, Int, Int) -> Boolean,
    ): Boolean {
        val inp = context.contentResolver.openInputStream(uri) ?: return false
        inp.use { raw ->
            val bis = BufferedInputStream(raw, 65536)
            val hdr = ByteArray(92)
            if (readExact(bis, hdr) < 92) return false
            if (String(hdr, 0, 4, Charsets.US_ASCII) != "DSD ") return false
            val bb = ByteBuffer.wrap(hdr).order(ByteOrder.LITTLE_ENDIAN)
            val channels = bb.getInt(52)
            val dsdRate = bb.getInt(56)
            val bps = bb.getInt(60)
            val sampleCnt = bb.getLong(64)
            val blkSz = bb.getInt(72)
            if (channels != 2 || dsdRate < 2822400 || blkSz <= 0 || blkSz > 65536) return false

            val dopRate = dsdRate / 16
            val totalDopFrames = (sampleCnt / 16L)
            val fmt = AudioPcmFormat(dopRate, 2, 3, true, totalDopFrames * 6L, 92L)
            if (!onFormatReady(fmt)) return false

            val framesPerBlk = blkSz / 2
            val skipBlks = ((seekSec.coerceAtLeast(0.0) * dopRate).roundToLong() / framesPerBlk).coerceAtLeast(0)
            if (skipBlks > 0) skipFully(bis, skipBlks * blkSz * 2L)

            val lBlk = ByteArray(blkSz)
            val rBlk = ByteArray(blkSz)
            val out = ByteArray(framesPerBlk * 6)
            val lsbFirst = bps == 1
            var marker: Byte = 0x05

            while (!isCancelled()) {
                if (readExact(bis, lBlk) < blkSz || readExact(bis, rBlk) < blkSz) break
                var o = 0
                for (f in 0 until framesPerBlk) {
                    val i = f * 2
                    val l0 = if (lsbFirst) BIT_REV[lBlk[i].toInt() and 0xFF] else lBlk[i]
                    val l1 = if (lsbFirst) BIT_REV[lBlk[i + 1].toInt() and 0xFF] else lBlk[i + 1]
                    val r0 = if (lsbFirst) BIT_REV[rBlk[i].toInt() and 0xFF] else rBlk[i]
                    val r1 = if (lsbFirst) BIT_REV[rBlk[i + 1].toInt() and 0xFF] else rBlk[i + 1]
                    out[o++] = l1; out[o++] = l0; out[o++] = marker
                    out[o++] = r1; out[o++] = r0; out[o++] = marker
                    marker = if (marker == 0x05.toByte()) 0xFA.toByte() else 0x05.toByte()
                }
                if (!onPcmChunk(out, 0, o)) return false
            }
            return true
        }
    }

    private fun streamLocalViaMediaCodec(
        context: Context,
        uri: Uri,
        seekSec: Double,
        isCancelled: () -> Boolean,
        onFormatReady: (AudioPcmFormat) -> Boolean,
        onPcmChunk: (ByteArray, Int, Int) -> Boolean,
    ): Boolean {
        val extractor = MediaExtractor()
        var codec: MediaCodec? = null
        return try {
            extractor.setDataSource(context, uri, null)
            var trackIdx = -1
            var trackFmt: MediaFormat? = null
            for (i in 0 until extractor.trackCount) {
                val f = extractor.getTrackFormat(i)
                val mime = f.getString(MediaFormat.KEY_MIME) ?: ""
                if (mime.startsWith("audio/")) {
                    trackIdx = i
                    trackFmt = f
                    break
                }
            }
            if (trackIdx < 0 || trackFmt == null) return false
            extractor.selectTrack(trackIdx)
            if (seekSec > 0.1) {
                extractor.seekTo((seekSec * 1_000_000.0).roundToLong(), MediaExtractor.SEEK_TO_CLOSEST_SYNC)
            }

            val mime = trackFmt.getString(MediaFormat.KEY_MIME)!!
            codec = MediaCodec.createDecoderByType(mime)
            codec.configure(trackFmt, null, null, 0)
            codec.start()

            var formatNotified = false
            var sawInputEos = false
            var sawOutputEos = false
            val info = MediaCodec.BufferInfo()

            while (!sawOutputEos && !isCancelled()) {
                if (!sawInputEos) {
                    val inIdx = codec.dequeueInputBuffer(10_000)
                    if (inIdx >= 0) {
                        val inBuf = codec.getInputBuffer(inIdx)!!
                        val sz = extractor.readSampleData(inBuf, 0)
                        if (sz < 0) {
                            codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                            sawInputEos = true
                        } else {
                            codec.queueInputBuffer(inIdx, 0, sz, extractor.sampleTime, 0)
                            extractor.advance()
                        }
                    }
                }

                val outIdx = codec.dequeueOutputBuffer(info, 10_000)
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    val of = codec.outputFormat
                    val sr = of.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                    val ch = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                    val enc = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && of.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
                        of.getInteger(MediaFormat.KEY_PCM_ENCODING)
                    } else AudioFormat.ENCODING_PCM_16BIT
                    val bps = when (enc) {
                        AudioFormat.ENCODING_PCM_24BIT_PACKED -> 3
                        AudioFormat.ENCODING_PCM_32BIT -> 4
                        else -> 2
                    }
                    if (!formatNotified) {
                        formatNotified = true
                        if (!onFormatReady(AudioPcmFormat(sr, ch, bps, false, 0L, 0L))) return false
                    }
                } else if (outIdx >= 0) {
                    if (!formatNotified) {
                        val sr = trackFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                        val ch = trackFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                        formatNotified = true
                        if (!onFormatReady(AudioPcmFormat(sr, ch, 2, false, 0L, 0L))) return false
                    }
                    if (info.size > 0) {
                        val outBuf = codec.getOutputBuffer(outIdx)!!
                        outBuf.position(info.offset)
                        val arr = ByteArray(info.size)
                        outBuf.get(arr)
                        if (!onPcmChunk(arr, 0, arr.size)) {
                            codec.releaseOutputBuffer(outIdx, false)
                            return false
                        }
                    }
                    codec.releaseOutputBuffer(outIdx, false)
                    if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) sawOutputEos = true
                }
            }
            true
        } catch (e: Exception) {
            Log.e(TAG, "MediaCodec decode failed: ${e.message}")
            false
        } finally {
            try { codec?.stop(); codec?.release() } catch (_: Exception) {}
            try { extractor.release() } catch (_: Exception) {}
        }
    }

    private fun readExact(inp: InputStream, buf: ByteArray): Int {
        var total = 0
        while (total < buf.size) {
            val n = inp.read(buf, total, buf.size - total)
            if (n <= 0) break
            total += n
        }
        return total
    }

    private fun skipFully(inp: InputStream, bytes: Long) {
        var rem = bytes
        val scratch = ByteArray(8192)
        while (rem > 0) {
            val s = inp.skip(rem)
            if (s > 0) {
                rem -= s
            } else {
                val n = inp.read(scratch, 0, minOf(scratch.size.toLong(), rem).toInt())
                if (n <= 0) break
                rem -= n
            }
        }
    }
}
