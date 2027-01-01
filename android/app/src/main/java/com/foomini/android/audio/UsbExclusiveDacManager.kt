package com.foomini.android.audio

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.os.Build
import android.util.Log
import com.foomini.android.model.UsbAltSetting
import com.foomini.android.model.UsbDacInfo
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Exclusive Hardware USB Audio Class (UAC1 / UAC2) DAC Manager.
 * Detaches Android's kernel snd-usb-audio driver (force=true), queries exact UAC2 clock ranges,
 * locks the DAC hardware crystal to the exact source sample rate, and pumps bit-perfect PCM/DoP
 * directly through native C++ Linux usbdevfs Isochronous URBs (bypassing AudioFlinger 100%!).
 */
class UsbExclusiveDacManager(private val context: Context) {

    companion object {
        const val ACTION_USB_PERMISSION = "com.foomini.android.USB_PERMISSION"
        private const val TAG = "FoominiUsbDac"

        // UAC2 Control Requests
        private const val UAC2_REQ_CUR = 0x01
        private const val UAC2_REQ_RANGE = 0x02
        private const val UAC2_CS_SAM_FREQ_CONTROL = 0x01
        private const val UAC2_FU_VOLUME_CONTROL = 0x02

        // UAC1 Control Requests
        private const val UAC1_SET_CUR = 0x01
        private const val UAC1_EP_SAMPLING_FREQ_CONTROL = 0x01

        private val STANDARD_RATES = listOf(44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000, 705600, 768000)

        init {
            System.loadLibrary("foomini_usb")
        }
    }

    private external fun nativeStartStream(
        fd: Int,
        ifaceNum: Int,
        altSetting: Int,
        epOut: Int,
        maxPacketSize: Int,
        epFeedback: Int,
        fbMaxPacket: Int,
        isHighSpeed: Boolean,
        bInterval: Int,
        sampleRate: Int,
        channels: Int,
        inputBytesPerSample: Int,
        usbSubslotBytes: Int,
        isDop: Boolean,
    ): Boolean

    private external fun nativeStopStream()
    private external fun nativeWritePcm(data: ByteArray, offset: Int, length: Int): Int
    private external fun nativeFlush()
    private external fun nativeSetPaused(paused: Boolean)
    private external fun nativeSetVolume(gain: Float, fixedBitPerfect: Boolean)
    private external fun nativeGetFramesPlayed(): Long
    private external fun nativeGetRingBufferedBytes(): Int

    private val usbManager = context.getSystemService(Context.USB_SERVICE) as UsbManager
    private var activeDevice: UsbDevice? = null
    private var activeConnection: UsbDeviceConnection? = null
    private var claimedControlIface: UsbInterface? = null
    private var claimedStreamIface: UsbInterface? = null
    private var activeDacInfo: UsbDacInfo? = null
    private var streamActive = false
    private var activeSampleRate = 0
    private var activeBitDepth = 0
    private var activeIsDop = false
    var fixedBitPerfectVolume: Boolean = true
        set(value) {
            field = value
            nativeSetVolume(currentVolume, value)
        }
    var currentVolume: Float = 1.0f
        private set

    fun findUsbAudioDevices(): List<UsbDevice> {
        return usbManager.deviceList.values.filter { dev ->
            (0 until dev.interfaceCount).any { idx ->
                dev.getInterface(idx).interfaceClass == UsbConstants.USB_CLASS_AUDIO
            }
        }
    }

    fun getPrimaryDacInfo(): UsbDacInfo? {
        if (activeDacInfo != null && activeConnection != null) return activeDacInfo
        val dev = findUsbAudioDevices().firstOrNull() ?: return null
        val hasPerm = usbManager.hasPermission(dev)
        if (!hasPerm) {
            return UsbDacInfo(
                deviceName = dev.deviceName,
                productName = dev.productName?.trim().orEmpty().ifEmpty { "USB Audio DAC" },
                manufacturerName = dev.manufacturerName?.trim().orEmpty(),
                vendorId = dev.vendorId,
                productId = dev.productId,
                uacVersion = 2,
                controlInterfaceNum = 0,
                clockSourceId = 0,
                featureUnitId = 0,
                hasHardwareVolume = false,
                isHighSpeed = true,
                altSettings = emptyList(),
                supportedRates = listOf(44100, 48000, 96000, 192000),
                maxBitDepth = 24,
                hasPermission = false,
                isEf499OrHiFi = "${dev.productName} ${dev.manufacturerName}".contains("EF499", true)
                    || "${dev.productName} ${dev.manufacturerName}".contains("HIFIMAN", true),
            )
        }
        val conn = usbManager.openDevice(dev) ?: return null
        return try {
            val raw = conn.rawDescriptors ?: return null
            val parsed = UsbAudioDescriptorParser.parse(dev, raw, true) ?: return null
            enrichUac2ClockRates(conn, parsed)
        } finally {
            conn.close()
        }
    }

    fun requestPermissionForPrimaryDac(): Boolean {
        val dev = findUsbAudioDevices().firstOrNull() ?: return false
        if (usbManager.hasPermission(dev)) return true
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        val intent = Intent(ACTION_USB_PERMISSION).setPackage(context.packageName)
        val pi = PendingIntent.getBroadcast(context, 0, intent, flags)
        usbManager.requestPermission(dev, pi)
        return false
    }

    fun isStreaming(): Boolean = streamActive
    fun getActiveSampleRate(): Int = activeSampleRate
    fun getActiveBitDepth(): Int = activeBitDepth
    fun isActiveDop(): Boolean = activeIsDop
    fun getFramesPlayed(): Long = nativeGetFramesPlayed()
    fun getBufferedBytes(): Int = nativeGetRingBufferedBytes()

    fun openAndStart(
        requestedSampleRate: Int,
        channels: Int,
        inputBytesPerSample: Int,
        isDop: Boolean,
    ): Boolean {
        val dev = findUsbAudioDevices().firstOrNull() ?: return false
        if (!usbManager.hasPermission(dev)) {
            Log.w(TAG, "USB DAC permission not yet granted")
            return false
        }

        // Reuse existing connection if same device
        if (activeDevice?.deviceName != dev.deviceName || activeConnection == null) {
            closeDevice()
            val conn = usbManager.openDevice(dev) ?: return false
            val raw = conn.rawDescriptors
            if (raw == null) {
                conn.close()
                return false
            }
            val parsed = UsbAudioDescriptorParser.parse(dev, raw, true)
            if (parsed == null) {
                conn.close()
                return false
            }
            activeDevice = dev
            activeConnection = conn
            activeDacInfo = enrichUac2ClockRates(conn, parsed)
        }

        val conn = activeConnection ?: return false
        val info = activeDacInfo ?: return false
        val alt = pickBestAltSetting(info, channels, inputBytesPerSample, isDop) ?: return false

        // Claim AudioControl (optional) + AudioStreaming (MANDATORY force=true to detach Android kernel snd-usb-audio!)
        val streamIface = findInterfaceByNumberAndAlt(dev, alt.interfaceNum, alt.altSetting)
            ?: findInterfaceByNumber(dev, alt.interfaceNum)
            ?: return false

        if (claimedStreamIface != null && claimedStreamIface != streamIface) {
            try { conn.releaseInterface(claimedStreamIface) } catch (_: Exception) {}
            claimedStreamIface = null
        }
        if (claimedStreamIface == null) {
            if (!conn.claimInterface(streamIface, true)) {
                Log.e(TAG, "Failed to claim USB AudioStreaming interface ${alt.interfaceNum}")
                return false
            }
            claimedStreamIface = streamIface
        }

        val ctrlIface = findInterfaceByNumber(dev, info.controlInterfaceNum)
        if (ctrlIface != null && claimedControlIface == null) {
            if (conn.claimInterface(ctrlIface, true)) {
                claimedControlIface = ctrlIface
            }
        }

        // Pick closest supported sample rate (exact match preferred!)
        val targetRate = pickBestSampleRate(info, alt, requestedSampleRate)

        // Lock DAC hardware crystal clock to exact sample rate!
        val clockOk = setHardwareSampleRate(conn, info, alt, targetRate)
        if (!clockOk) {
            Log.w(TAG, "Hardware clock set returned non-positive for $targetRate Hz (continuing with stream start)")
        }

        // When fixedBitPerfectVolume or DoP, ensure hardware volume isn't muted
        nativeSetVolume(currentVolume, fixedBitPerfectVolume || isDop)

        val ok = nativeStartStream(
            fd = conn.fileDescriptor,
            ifaceNum = alt.interfaceNum,
            altSetting = alt.altSetting,
            epOut = alt.epOutAddress,
            maxPacketSize = alt.epOutMaxPacket,
            epFeedback = alt.epFeedbackAddress,
            fbMaxPacket = alt.epFeedbackMaxPacket,
            isHighSpeed = info.isHighSpeed,
            bInterval = alt.epOutInterval,
            sampleRate = targetRate,
            channels = channels.coerceAtMost(alt.channels),
            inputBytesPerSample = inputBytesPerSample,
            usbSubslotBytes = alt.subslotSize,
            isDop = isDop,
        )

        if (ok) {
            streamActive = true
            activeSampleRate = targetRate
            activeBitDepth = if (isDop) 1 else (inputBytesPerSample * 8).coerceAtMost(alt.bitResolution)
            activeIsDop = isDop
            Log.i(TAG, "USB Exclusive active: ${info.productName} @ ${targetRate}Hz / ${alt.bitResolution}bit (subslot=${alt.subslotSize}, DoP=$isDop)")
        }
        return ok
    }

    fun writePcm(data: ByteArray, offset: Int, length: Int): Int = nativeWritePcm(data, offset, length)
    fun flush() = nativeFlush()
    fun setPaused(paused: Boolean) = nativeSetPaused(paused)

    fun setVolume(vol01: Float) {
        currentVolume = vol01.coerceIn(0f, 1f)
        nativeSetVolume(currentVolume, fixedBitPerfectVolume || activeIsDop)
    }

    fun stopStream() {
        if (streamActive) {
            nativeStopStream()
            streamActive = false
        }
    }

    fun closeDevice() {
        stopStream()
        activeConnection?.let { conn ->
            claimedStreamIface?.let { try { conn.releaseInterface(it) } catch (_: Exception) {} }
            claimedControlIface?.let { try { conn.releaseInterface(it) } catch (_: Exception) {} }
            try { conn.close() } catch (_: Exception) {}
        }
        claimedStreamIface = null
        claimedControlIface = null
        activeConnection = null
        activeDevice = null
        activeDacInfo = null
    }

    private fun enrichUac2ClockRates(conn: UsbDeviceConnection, info: UsbDacInfo): UsbDacInfo {
        if (info.uacVersion != 2 || info.clockSourceId == 0) return info
        val buf = ByteArray(256)
        val wValue = UAC2_CS_SAM_FREQ_CONTROL shl 8
        val wIndex = (info.clockSourceId shl 8) or (info.controlInterfaceNum and 0xFF)
        val got = conn.controlTransfer(0xA1, UAC2_REQ_RANGE, wValue, wIndex, buf, buf.size, 500)
        if (got < 14) return info

        val numSubRanges = (buf[0].toInt() and 0xFF) or ((buf[1].toInt() and 0xFF) shl 8)
        val rates = mutableListOf<Int>()
        for (i in 0 until numSubRanges) {
            val off = 2 + i * 12
            if (off + 12 > got) break
            val minR = u32le(buf, off)
            val maxR = u32le(buf, off + 4)
            if (minR == maxR && minR in 8000..768000) {
                rates.add(minR)
            } else {
                STANDARD_RATES.filter { it in minR..maxR }.forEach { rates.add(it) }
            }
        }
        if (rates.isEmpty()) return info
        return info.copy(supportedRates = rates.distinct().sorted())
    }

    private fun setHardwareSampleRate(
        conn: UsbDeviceConnection,
        info: UsbDacInfo,
        alt: UsbAltSetting,
        sampleRate: Int,
    ): Boolean {
        return if (info.uacVersion == 2 && info.clockSourceId != 0) {
            val data = byteArrayOf(
                (sampleRate and 0xFF).toByte(),
                ((sampleRate shr 8) and 0xFF).toByte(),
                ((sampleRate shr 16) and 0xFF).toByte(),
                ((sampleRate shr 24) and 0xFF).toByte(),
            )
            val wValue = UAC2_CS_SAM_FREQ_CONTROL shl 8
            val wIndex = (info.clockSourceId shl 8) or (info.controlInterfaceNum and 0xFF)
            val rc = conn.controlTransfer(0x21, UAC2_REQ_CUR, wValue, wIndex, data, 4, 500)
            Log.i(TAG, "UAC2 SET_CUR clock(${info.clockSourceId}) = $sampleRate Hz -> rc=$rc")
            rc == 4
        } else {
            // UAC1 endpoint sampling frequency control (3-byte LE)
            val data = byteArrayOf(
                (sampleRate and 0xFF).toByte(),
                ((sampleRate shr 8) and 0xFF).toByte(),
                ((sampleRate shr 16) and 0xFF).toByte(),
            )
            val wValue = UAC1_EP_SAMPLING_FREQ_CONTROL shl 8
            val wIndex = alt.epOutAddress and 0xFF
            val rc = conn.controlTransfer(0x22, UAC1_SET_CUR, wValue, wIndex, data, 3, 500)
            Log.i(TAG, "UAC1 SET_CUR ep(0x${wIndex.toString(16)}) = $sampleRate Hz -> rc=$rc")
            rc == 3
        }
    }

    private fun pickBestAltSetting(info: UsbDacInfo, channels: Int, inputBytes: Int, isDop: Boolean): UsbAltSetting? {
        val stereo = info.altSettings.filter { it.channels >= channels.coerceAtLeast(2) }.ifEmpty { info.altSettings }
        val minSubslot = if (isDop) 3 else inputBytes
        // Prefer exact or wider bit container (24-in-32 or S24_3LE for 24-bit/DoP; widest clean bit depth!)
        return stereo.sortedWith(
            compareByDescending<UsbAltSetting> { it.subslotSize >= minSubslot }
                .thenByDescending { if (isDop) (it.bitResolution >= 24) else (it.bitResolution >= inputBytes * 8) }
                .thenByDescending { it.subslotSize == 4 } // 32-bit container (24-in-32) is universally cleanest on UAC2 DACs
                .thenByDescending { it.bitResolution }
                .thenByDescending { it.epOutMaxPacket }
        ).firstOrNull()
    }

    private fun pickBestSampleRate(info: UsbDacInfo, alt: UsbAltSetting, requested: Int): Int {
        val rates = alt.discreteRates.ifEmpty { info.supportedRates }
        if (rates.isEmpty()) return requested
        if (requested in rates) return requested
        // Prefer integer multiple/divisor in same 44.1k or 48k clock family
        val sameFamily = rates.filter { (requested % 44100 == 0 && it % 44100 == 0) || (requested % 48000 == 0 && it % 48000 == 0) }
        val pool = sameFamily.ifEmpty { rates }
        return pool.minByOrNull { abs(it - requested) } ?: requested
    }

    private fun findInterfaceByNumberAndAlt(dev: UsbDevice, num: Int, alt: Int): UsbInterface? {
        for (i in 0 until dev.interfaceCount) {
            val intf = dev.getInterface(i)
            if (intf.id == num && intf.alternateSetting == alt) return intf
        }
        return null
    }

    private fun findInterfaceByNumber(dev: UsbDevice, num: Int): UsbInterface? {
        for (i in 0 until dev.interfaceCount) {
            val intf = dev.getInterface(i)
            if (intf.id == num) return intf
        }
        return null
    }

    private fun u32le(b: ByteArray, o: Int): Int =
        (b[o].toInt() and 0xFF) or
            ((b[o + 1].toInt() and 0xFF) shl 8) or
            ((b[o + 2].toInt() and 0xFF) shl 16) or
            ((b[o + 3].toInt() and 0xFF) shl 24)
}
