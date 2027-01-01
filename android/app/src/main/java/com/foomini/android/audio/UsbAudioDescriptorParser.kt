package com.foomini.android.audio

import android.hardware.usb.UsbDevice
import com.foomini.android.model.UsbAltSetting
import com.foomini.android.model.UsbDacInfo

/**
 * Complete binary USB Audio Class 1.0 (UAC1) & 2.0 (UAC2) Descriptor Parser.
 * Parses raw descriptors from UsbDeviceConnection.getRawDescriptors() to extract:
 *  - AudioControl interface, Clock Source entity (UAC2), Feature Unit (hardware volume)
 *  - All AudioStreaming OUT alternate settings, subslot sizes (16/24/32-bit), ISO OUT endpoint,
 *    and companion Explicit Async Feedback ISO IN endpoint!
 */
object UsbAudioDescriptorParser {

    private const val DESC_INTERFACE = 0x04
    private const val DESC_ENDPOINT = 0x05
    private const val DESC_CS_INTERFACE = 0x24
    private const val DESC_CS_ENDPOINT = 0x25

    private const val USB_CLASS_AUDIO = 0x01
    private const val SUBCLASS_AUDIOCONTROL = 0x01
    private const val SUBCLASS_AUDIOSTREAMING = 0x02

    private const val UAC2_PROTOCOL = 0x20

    // AudioControl subtypes
    private const val AC_FEATURE_UNIT = 0x06
    private const val AC_CLOCK_SOURCE = 0x0A // UAC2

    // AudioStreaming subtypes
    private const val AS_GENERAL = 0x01
    private const val AS_FORMAT_TYPE = 0x02

    private val STANDARD_RATES = listOf(44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000)

    fun parse(device: UsbDevice, raw: ByteArray, hasPermission: Boolean): UsbDacInfo? {
        if (raw.size < 18) return null

        var uacVersion = 1
        var acInterfaceNum = 0
        var clockSourceId = 0
        var featureUnitId = 0
        var hasHwVol = false

        var curClass = -1
        var curSubClass = -1
        var curProtocol = 0
        var curIfaceNum = -1
        var curAlt = 0

        // Current AudioStreaming alt-setting accumulator
        var curFormatType = 0
        var curFormatTag = 1
        var curChannels = 2
        var curSubslot = 2
        var curBitRes = 16
        var curRates = mutableListOf<Int>()
        var curEpOut = 0
        var curEpOutMaxPkt = 0
        var curEpOutInterval = 1
        var curEpFb = 0
        var curEpFbMaxPkt = 4
        var seenHighSpeedEp = false

        val altSettings = mutableListOf<UsbAltSetting>()

        fun flushAltSetting() {
            if (curClass == USB_CLASS_AUDIO &&
                curSubClass == SUBCLASS_AUDIOSTREAMING &&
                curAlt > 0 &&
                curEpOut != 0 &&
                curFormatType == 1 &&
                (curFormatTag == 1 || curFormatTag == 0) // PCM
            ) {
                altSettings.add(
                    UsbAltSetting(
                        interfaceNum = curIfaceNum,
                        altSetting = curAlt,
                        channels = curChannels.coerceIn(1, 8),
                        subslotSize = curSubslot.coerceIn(2, 4),
                        bitResolution = curBitRes.coerceIn(16, 32),
                        epOutAddress = curEpOut,
                        epOutMaxPacket = curEpOutMaxPkt,
                        epOutInterval = curEpOutInterval,
                        epFeedbackAddress = curEpFb,
                        epFeedbackMaxPacket = curEpFbMaxPkt,
                        discreteRates = curRates.distinct().sorted(),
                    )
                )
            }
            curFormatType = 0
            curFormatTag = 1
            curChannels = 2
            curSubslot = 2
            curBitRes = 16
            curRates = mutableListOf()
            curEpOut = 0
            curEpOutMaxPkt = 0
            curEpOutInterval = 1
            curEpFb = 0
            curEpFbMaxPkt = 4
        }

        var pos = 0
        while (pos + 2 <= raw.size) {
            val len = raw[pos].toInt() and 0xFF
            if (len < 2 || pos + len > raw.size) break
            val type = raw[pos + 1].toInt() and 0xFF

            when (type) {
                DESC_INTERFACE -> {
                    flushAltSetting()
                    if (len >= 9) {
                        curIfaceNum = raw[pos + 2].toInt() and 0xFF
                        curAlt = raw[pos + 3].toInt() and 0xFF
                        curClass = raw[pos + 5].toInt() and 0xFF
                        curSubClass = raw[pos + 6].toInt() and 0xFF
                        curProtocol = raw[pos + 7].toInt() and 0xFF
                        if (curClass == USB_CLASS_AUDIO && curSubClass == SUBCLASS_AUDIOCONTROL) {
                            acInterfaceNum = curIfaceNum
                            if (curProtocol == UAC2_PROTOCOL) uacVersion = 2
                        } else if (curClass == USB_CLASS_AUDIO && curSubClass == SUBCLASS_AUDIOSTREAMING) {
                            if (curProtocol == UAC2_PROTOCOL) uacVersion = 2
                        }
                    }
                }

                DESC_CS_INTERFACE -> {
                    if (curClass == USB_CLASS_AUDIO && len >= 4) {
                        val subType = raw[pos + 2].toInt() and 0xFF
                        if (curSubClass == SUBCLASS_AUDIOCONTROL) {
                            if (subType == AC_CLOCK_SOURCE && len >= 8) {
                                // UAC2 Clock Source Descriptor: bClockID at offset 3
                                if (clockSourceId == 0) {
                                    clockSourceId = raw[pos + 3].toInt() and 0xFF
                                }
                            } else if (subType == AC_FEATURE_UNIT && len >= 7) {
                                val unitId = raw[pos + 3].toInt() and 0xFF
                                if (featureUnitId == 0) {
                                    featureUnitId = unitId
                                    hasHwVol = true
                                }
                            }
                        } else if (curSubClass == SUBCLASS_AUDIOSTREAMING) {
                            if (subType == AS_GENERAL) {
                                if (uacVersion == 2 && len >= 16) {
                                    // UAC2 AS_GENERAL: bFormatType(5), bmFormats(6..9), bNrChannels(10)
                                    curFormatType = raw[pos + 5].toInt() and 0xFF
                                    val bmFormats = u32le(raw, pos + 6)
                                    curFormatTag = if ((bmFormats and 0x01) != 0) 1 else 0
                                    curChannels = raw[pos + 10].toInt() and 0xFF
                                } else if (len >= 7) {
                                    // UAC1 AS_GENERAL: wFormatTag(5..6)
                                    curFormatTag = u16le(raw, pos + 5)
                                }
                            } else if (subType == AS_FORMAT_TYPE) {
                                if (uacVersion == 2 && len >= 6) {
                                    // UAC2 FORMAT_TYPE_I: bFormatType(3), bSubslotSize(4), bBitResolution(5)
                                    curFormatType = raw[pos + 3].toInt() and 0xFF
                                    curSubslot = raw[pos + 4].toInt() and 0xFF
                                    curBitRes = raw[pos + 5].toInt() and 0xFF
                                } else if (len >= 8) {
                                    // UAC1 FORMAT_TYPE_I: bFormatType(3), bNrChannels(4), bSubframeSize(5), bBitResolution(6), bSamFreqType(7)
                                    curFormatType = raw[pos + 3].toInt() and 0xFF
                                    curChannels = raw[pos + 4].toInt() and 0xFF
                                    curSubslot = raw[pos + 5].toInt() and 0xFF
                                    curBitRes = raw[pos + 6].toInt() and 0xFF
                                    val freqType = raw[pos + 7].toInt() and 0xFF
                                    if (freqType == 0 && len >= 14) {
                                        val minRate = u24le(raw, pos + 8)
                                        val maxRate = u24le(raw, pos + 11)
                                        STANDARD_RATES.filter { it in minRate..maxRate }.forEach { curRates.add(it) }
                                    } else {
                                        for (i in 0 until freqType) {
                                            val off = pos + 8 + i * 3
                                            if (off + 3 <= pos + len) {
                                                val r = u24le(raw, off)
                                                if (r in 8000..768000) curRates.add(r)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                DESC_ENDPOINT -> {
                    if (curClass == USB_CLASS_AUDIO && curSubClass == SUBCLASS_AUDIOSTREAMING && len >= 7) {
                        val epAddr = raw[pos + 2].toInt() and 0xFF
                        val bmAttr = raw[pos + 3].toInt() and 0xFF
                        val xferType = bmAttr and 0x03
                        val maxPkt = u16le(raw, pos + 4) and 0x07FF
                        val interval = raw[pos + 6].toInt() and 0xFF
                        if (xferType == 0x01) { // ISOCHRONOUS
                            val isIn = (epAddr and 0x80) != 0
                            if (!isIn && curEpOut == 0) {
                                curEpOut = epAddr
                                curEpOutMaxPkt = maxPkt
                                curEpOutInterval = interval.coerceAtLeast(1)
                                if (uacVersion == 2 || maxPkt > 512) seenHighSpeedEp = true
                            } else if (isIn && curEpOut != 0 && curEpFb == 0) {
                                // Explicit feedback endpoint on OUT AudioStreaming alt setting!
                                val usage = (bmAttr shr 4) and 0x03
                                if (usage == 0x01 || maxPkt <= 8) {
                                    curEpFb = epAddr
                                    curEpFbMaxPkt = maxPkt.coerceIn(3, 8)
                                }
                            }
                        }
                    }
                }
            }
            pos += len
        }
        flushAltSetting()

        if (altSettings.isEmpty()) return null

        val prod = device.productName?.trim().orEmpty().ifEmpty { "USB Audio DAC" }
        val mfg = device.manufacturerName?.trim().orEmpty()
        val combined = "$prod $mfg".lowercase()
        val isHiFi = combined.contains("ef499") || combined.contains("hifiman")
            || combined.contains("comtrue") || combined.contains("ct7601") || combined.contains("sxw")
            || combined.contains("xmos") || combined.contains("fiio") || combined.contains("hiby")
            || combined.contains("ifi") || combined.contains("moondrop") || combined.contains("cayin")
            || combined.contains("shanling") || combined.contains("topping") || combined.contains("smsl")

        val rates = altSettings.flatMap { it.discreteRates }.distinct().sorted().ifEmpty {
            if (uacVersion == 2) listOf(44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000)
            else listOf(44100, 48000, 96000)
        }

        return UsbDacInfo(
            deviceName = device.deviceName,
            productName = prod,
            manufacturerName = mfg,
            vendorId = device.vendorId,
            productId = device.productId,
            uacVersion = uacVersion,
            controlInterfaceNum = acInterfaceNum,
            clockSourceId = clockSourceId,
            featureUnitId = featureUnitId,
            hasHardwareVolume = hasHwVol,
            isHighSpeed = uacVersion == 2 || seenHighSpeedEp,
            altSettings = altSettings,
            supportedRates = rates,
            maxBitDepth = altSettings.maxOfOrNull { it.bitResolution } ?: 16,
            hasPermission = hasPermission,
            isEf499OrHiFi = isHiFi,
        )
    }

    private fun u16le(b: ByteArray, o: Int): Int =
        (b[o].toInt() and 0xFF) or ((b[o + 1].toInt() and 0xFF) shl 8)

    private fun u24le(b: ByteArray, o: Int): Int =
        (b[o].toInt() and 0xFF) or ((b[o + 1].toInt() and 0xFF) shl 8) or ((b[o + 2].toInt() and 0xFF) shl 16)

    private fun u32le(b: ByteArray, o: Int): Int =
        (b[o].toInt() and 0xFF) or
            ((b[o + 1].toInt() and 0xFF) shl 8) or
            ((b[o + 2].toInt() and 0xFF) shl 16) or
            ((b[o + 3].toInt() and 0xFF) shl 24)
}
