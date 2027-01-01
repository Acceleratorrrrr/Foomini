package com.foomini.android.net

import android.content.ContentUris
import android.content.Context
import android.provider.MediaStore
import com.foomini.android.model.Track
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.GZIPInputStream

object FoominiApiClient {

    fun getJson(
        urlStr: String,
        timeoutMs: Int = 8000,
        authToken: String = "",
        writeKey: String = "",
    ): String {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            connectTimeout = timeoutMs
            readTimeout = timeoutMs
            setRequestProperty("Accept", "application/json")
            if (authToken.isNotBlank()) setRequestProperty("Authorization", "Bearer $authToken")
            if (writeKey.isNotBlank()) setRequestProperty("X-Foomini-Write-Key", writeKey)
        }
        return try {
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: "{}"
            if (code in 200..299) body else """{"ok":false,"httpStatus":$code,"error":${JSONObject.quote(body)}}"""
        } finally {
            conn.disconnect()
        }
    }

    fun postJson(
        urlStr: String,
        payload: String,
        timeoutMs: Int = 8000,
        authToken: String = "",
        writeKey: String = "",
    ): String {
        val bytes = payload.toByteArray(Charsets.UTF_8)
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = timeoutMs
            readTimeout = timeoutMs
            doOutput = true
            setRequestProperty("Content-Type", "application/json; charset=utf-8")
            setRequestProperty("Content-Length", bytes.size.toString())
            if (authToken.isNotBlank()) setRequestProperty("Authorization", "Bearer $authToken")
            if (writeKey.isNotBlank()) setRequestProperty("X-Foomini-Write-Key", writeKey)
        }
        return try {
            conn.outputStream.use { it.write(bytes) }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: "{}"
            if (code in 200..299) body else """{"ok":false,"httpStatus":$code,"body":${JSONObject.quote(body)}}"""
        } finally {
            conn.disconnect()
        }
    }

    /**
     * Generic CORS-free HTTP request with custom headers (Referer / User-Agent / Cookie / Form POST)
     * for desktop-grade multi-source lyrics search (AMLL TTML, QQ QRC, NetEase YRC, Kugou KRC, LRCLIB).
     */
    fun httpRequest(
        method: String,
        urlStr: String,
        body: String?,
        headersJson: String?,
        timeoutMs: Int = 8000,
    ): JSONObject {
        val out = JSONObject()
        val safeTimeout = timeoutMs.coerceIn(1500, 20000)
        var conn: HttpURLConnection? = null
        return try {
            val m = method.uppercase().ifEmpty { "GET" }
            conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                requestMethod = m
                connectTimeout = safeTimeout
                readTimeout = safeTimeout
                instanceFollowRedirects = true
                setRequestProperty("Accept-Encoding", "gzip")
                setRequestProperty("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")
            }

            if (!headersJson.isNullOrBlank()) {
                try {
                    val hdrs = JSONObject(headersJson)
                    val keys = hdrs.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        val v = hdrs.optString(k, "")
                        if (k.isNotBlank() && v.isNotEmpty()) {
                            conn.setRequestProperty(k, v)
                        }
                    }
                } catch (_: Exception) {}
            }

            if (m == "POST" || m == "PUT") {
                val bytes = (body ?: "").toByteArray(Charsets.UTF_8)
                conn.doOutput = true
                if (conn.getRequestProperty("Content-Type").isNullOrBlank()) {
                    conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=utf-8")
                }
                conn.setRequestProperty("Content-Length", bytes.size.toString())
                conn.outputStream.use { it.write(bytes) }
            }

            val code = conn.responseCode
            val rawStream = if (code in 200..399) conn.inputStream else conn.errorStream
            val text = if (rawStream != null) {
                val isGzip = conn.contentEncoding?.equals("gzip", ignoreCase = true) == true
                val input = if (isGzip) GZIPInputStream(rawStream) else rawStream
                input.use { stream ->
                    val baos = ByteArrayOutputStream()
                    val buf = ByteArray(16384)
                    var total = 0
                    val maxBytes = 12 * 1024 * 1024
                    while (true) {
                        val n = stream.read(buf)
                        if (n <= 0) break
                        val take = minOf(n, maxBytes - total)
                        if (take > 0) {
                            baos.write(buf, 0, take)
                            total += take
                        }
                        if (total >= maxBytes) break
                    }
                    baos.toString(Charsets.UTF_8.name())
                }
            } else {
                ""
            }

            out.put("success", code in 200..299)
            out.put("async", false)
            out.put("status", code)
            out.put("body", text)
        } catch (e: Exception) {
            out.put("success", false)
            out.put("async", false)
            out.put("status", 0)
            out.put("body", "")
            out.put("error", e.message ?: "HTTP_ERROR")
        } finally {
            conn?.disconnect()
        }
    }

    /**
     * Scans phone-local audio library via Android MediaStore so Foomini Android also works completely offline!
     */
    fun scanPhoneLocalAudio(context: Context): JSONArray {
        val arr = JSONArray()
        val projection = arrayOf(
            MediaStore.Audio.Media._ID,
            MediaStore.Audio.Media.TITLE,
            MediaStore.Audio.Media.ARTIST,
            MediaStore.Audio.Media.ALBUM,
            MediaStore.Audio.Media.DURATION,
            MediaStore.Audio.Media.DISPLAY_NAME,
            MediaStore.Audio.Media.ALBUM_ID,
        )
        val sel = "${MediaStore.Audio.Media.IS_MUSIC} != 0 OR ${MediaStore.Audio.Media.DISPLAY_NAME} LIKE '%.flac' OR ${MediaStore.Audio.Media.DISPLAY_NAME} LIKE '%.wav' OR ${MediaStore.Audio.Media.DISPLAY_NAME} LIKE '%.dsf'"
        try {
            context.contentResolver.query(
                MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                projection,
                sel,
                null,
                "${MediaStore.Audio.Media.DATE_ADDED} DESC",
            )?.use { c ->
                val idCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media._ID)
                val titleCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media.TITLE)
                val artistCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media.ARTIST)
                val albumCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media.ALBUM)
                val durCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media.DURATION)
                val nameCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media.DISPLAY_NAME)

                while (c.moveToNext()) {
                    val mid = c.getLong(idCol)
                    val disp = c.getString(nameCol) ?: ""
                    val ext = File(disp).extension.lowercase().ifEmpty { "mp3" }
                    val contentUri = ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, mid).toString()
                    val tr = Track(
                        id = "local_$mid",
                        title = c.getString(titleCol)?.takeIf { it.isNotBlank() } ?: disp.substringBeforeLast("."),
                        artist = c.getString(artistCol)?.takeIf { it != "<unknown>" && it.isNotBlank() } ?: "本地曲目",
                        album = c.getString(albumCol)?.takeIf { it != "<unknown>" } ?: "本机存储",
                        duration = c.getLong(durCol) / 1000.0,
                        sampleRate = if (ext == "dsf" || ext == "dff") 2822400 else 44100,
                        bitDepth = if (ext == "dsf" || ext == "dff") 1 else 16,
                        channels = 2,
                        codec = ext.uppercase(),
                        ext = ext,
                        isDsd = ext == "dsf" || ext == "dff",
                        isHiRes = ext == "dsf" || ext == "dff",
                        isLocal = true,
                        localUri = contentUri,
                    )
                    arr.put(tr.toJson())
                }
            }
        } catch (_: Exception) {}
        return arr
    }
}
