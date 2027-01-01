package com.foomini.android.model

import org.json.JSONArray
import org.json.JSONObject

data class Track(
    val id: String,
    val title: String,
    val artist: String,
    val album: String,
    val duration: Double,
    val sampleRate: Int,
    val bitDepth: Int,
    val channels: Int = 2,
    val codec: String = "",
    val ext: String = "",
    val isCue: Boolean = false,
    val isDsd: Boolean = false,
    val isHiRes: Boolean = false,
    val favorite: Boolean = false,
    val canRawStream: Boolean = true,
    val coverUrl: String = "",
    val streamUrl: String = "",
    val wavUrl: String = "",
    val flacUrl: String = "",
    val opusUrl: String = "",
    val dopUrl: String = "",
    val isLocal: Boolean = false,
    val localUri: String = "",
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("title", title)
        put("artist", artist)
        put("album", album)
        put("duration", duration)
        put("sampleRate", sampleRate)
        put("bitDepth", bitDepth)
        put("channels", channels)
        put("codec", codec)
        put("ext", ext)
        put("isCue", isCue)
        put("isDsd", isDsd)
        put("isHiRes", isHiRes)
        put("favorite", favorite)
        put("canRawStream", canRawStream)
        put("coverUrl", coverUrl)
        put("streamUrl", streamUrl)
        put("wavUrl", wavUrl)
        put("flacUrl", flacUrl)
        put("opusUrl", opusUrl)
        put("dopUrl", dopUrl)
        put("isLocal", isLocal)
        put("localUri", localUri)
    }

    companion object {
        fun fromJson(o: JSONObject): Track = Track(
            id = o.optString("id", ""),
            title = o.optString("title", "未知曲目"),
            artist = o.optString("artist", "未知艺术家"),
            album = o.optString("album", ""),
            duration = o.optDouble("duration", 0.0),
            sampleRate = o.optInt("sampleRate", 44100),
            bitDepth = o.optInt("bitDepth", 16),
            channels = o.optInt("channels", 2),
            codec = o.optString("codec", ""),
            ext = o.optString("ext", ""),
            isCue = o.optBoolean("isCue", false),
            isDsd = o.optBoolean("isDsd", false),
            isHiRes = o.optBoolean("isHiRes", false),
            favorite = o.optBoolean("favorite", false),
            canRawStream = o.optBoolean("canRawStream", true),
            coverUrl = o.optString("coverUrl", ""),
            streamUrl = o.optString("streamUrl", ""),
            wavUrl = o.optString("wavUrl", ""),
            flacUrl = o.optString("flacUrl", ""),
            opusUrl = o.optString("opusUrl", ""),
            dopUrl = o.optString("dopUrl", ""),
            isLocal = o.optBoolean("isLocal", false),
            localUri = o.optString("localUri", ""),
        )
    }
}

data class UsbAltSetting(
    val interfaceNum: Int,
    val altSetting: Int,
    val channels: Int,
    val subslotSize: Int,        // 2, 3, or 4 bytes per sample
    val bitResolution: Int,      // 16, 24, or 32
    val epOutAddress: Int,
    val epOutMaxPacket: Int,
    val epOutInterval: Int,
    val epFeedbackAddress: Int = 0,
    val epFeedbackMaxPacket: Int = 4,
    val discreteRates: List<Int> = emptyList(),
)

data class UsbDacInfo(
    val deviceName: String,
    val productName: String,
    val manufacturerName: String,
    val vendorId: Int,
    val productId: Int,
    val uacVersion: Int,         // 1 or 2
    val controlInterfaceNum: Int,
    val clockSourceId: Int,
    val featureUnitId: Int,
    val hasHardwareVolume: Boolean,
    val isHighSpeed: Boolean,
    val altSettings: List<UsbAltSetting>,
    val supportedRates: List<Int>,
    val maxBitDepth: Int,
    val hasPermission: Boolean,
    val isEf499OrHiFi: Boolean,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("deviceName", deviceName)
        put("productName", productName)
        put("manufacturerName", manufacturerName)
        put("vendorId", String.format("%04X", vendorId))
        put("productId", String.format("%04X", productId))
        put("uacVersion", uacVersion)
        put("hasHardwareVolume", hasHardwareVolume)
        put("maxBitDepth", maxBitDepth)
        put("hasPermission", hasPermission)
        put("isEf499OrHiFi", isEf499OrHiFi)
        put("supportedRates", JSONArray(supportedRates))
    }
}

data class DlnaRenderer(
    val id: String,
    val friendlyName: String,
    val manufacturer: String,
    val modelName: String,
    val location: String,
    val host: String,
    val avTransportUrl: String,
    val renderingControlUrl: String,
    val connectionManagerUrl: String,
    val isHiFiPriority: Boolean,
    val supportsFlac: Boolean = true,
    val supportsWav: Boolean = true,
    val supportsDsd: Boolean = false,
    val supportsGapless: Boolean = true,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("friendlyName", friendlyName)
        put("manufacturer", manufacturer)
        put("modelName", modelName)
        put("location", location)
        put("host", host)
        put("isHiFiPriority", isHiFiPriority)
        put("supportsFlac", supportsFlac)
        put("supportsWav", supportsWav)
        put("supportsDsd", supportsDsd)
        put("supportsGapless", supportsGapless)
    }
}

enum class OutputRoute {
    LOCAL_AUTO,      // Auto-engages USB Exclusive -> Android 14 Bit-Perfect -> Standard AudioTrack
    USB_EXCLUSIVE,   // Strict USB UAC1/UAC2 Hardware Direct (bypass AudioFlinger 100%)
    ANDROID_BITPERF, // Android 14+ Official MIXER_BEHAVIOR_BIT_PERFECT
    DLNA_CAST,       // Remote UPnP / DLNA MediaRenderer (HiFiMAN EF499!)
}
