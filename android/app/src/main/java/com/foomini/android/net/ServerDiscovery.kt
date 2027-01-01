package com.foomini.android.net

import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.NetworkInterface

/**
 * UDP Broadcast Auto-Discovery for PC Foomini Cast Server (port 18499).
 * Broadcasts "FOOMINI_DISCOVER_V1" across all active IPv4 LAN subnets -> instant zero-config pairing!
 */
object ServerDiscovery {
    private const val TAG = "FoominiDiscover"
    private const val PORT = 18499

    fun discoverServers(timeoutMs: Int = 1800): JSONArray {
        val found = LinkedHashMap<String, JSONObject>()
        try {
            DatagramSocket().use { sock ->
                sock.broadcast = true
                sock.soTimeout = 300
                val msg = "FOOMINI_DISCOVER_V1".toByteArray(Charsets.UTF_8)

                val targets = LinkedHashSet<InetAddress>()
                targets.add(InetAddress.getByName("255.255.255.255"))
                try {
                    for (ni in NetworkInterface.getNetworkInterfaces()) {
                        if (!ni.isUp || ni.isLoopback) continue
                        for (ia in ni.interfaceAddresses) {
                            ia.broadcast?.let { targets.add(it) }
                        }
                    }
                } catch (_: Exception) {}

                for (addr in targets) {
                    try {
                        sock.send(DatagramPacket(msg, msg.size, addr, PORT))
                    } catch (_: Exception) {}
                }

                val deadline = System.currentTimeMillis() + timeoutMs
                val buf = ByteArray(4096)
                while (System.currentTimeMillis() < deadline) {
                    try {
                        val pkt = DatagramPacket(buf, buf.size)
                        sock.receive(pkt)
                        val text = String(pkt.data, 0, pkt.length, Charsets.UTF_8)
                        val obj = JSONObject(text)
                        if (obj.optString("magic") == "FOOMINI_CAST_V1") {
                            val senderIp = pkt.address.hostAddress ?: obj.optString("ip")
                            val port = obj.optInt("port", PORT)
                            val url = "http://$senderIp:$port"
                            obj.put("url", url)
                            obj.put("ip", senderIp)
                            found[url] = obj
                        }
                    } catch (_: Exception) {
                        // tick timeout
                    }
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Discovery error: ${e.message}")
        }
        return JSONArray(found.values.toList())
    }
}
