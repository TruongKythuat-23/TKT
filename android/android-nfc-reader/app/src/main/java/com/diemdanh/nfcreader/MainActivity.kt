package com.diemdanh.nfcreader

import android.content.Context
import android.nfc.NdefMessage
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.nfc.tech.Ndef
import android.os.Bundle
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.Charset
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity(), NfcAdapter.ReaderCallback {

    private var nfcAdapter: NfcAdapter? = null
    private val executor = Executors.newSingleThreadExecutor()

    private lateinit var edtServerUrl: EditText
    private lateinit var tvNfcStatus: TextView
    private lateinit var tvLastCard: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        edtServerUrl = findViewById(R.id.edtServerUrl)
        tvNfcStatus = findViewById(R.id.tvNfcStatus)
        tvLastCard = findViewById(R.id.tvLastCard)

        val prefs = getSharedPreferences("nfc_prefs", Context.MODE_PRIVATE)
        val savedUrl = prefs.getString("server_url", "http://127.0.0.1:5056") ?: "http://127.0.0.1:5056"
        edtServerUrl.setText(savedUrl)

        findViewById<Button>(R.id.btnSaveUrl).setOnClickListener {
            val url = edtServerUrl.text.toString().trim().trimEnd('/')
            prefs.edit().putString("server_url", url).apply()
            tvNfcStatus.text = "Đã lưu URL: $url"
        }

        findViewById<Button>(R.id.btnTestConnection).setOnClickListener {
            val baseUrl = edtServerUrl.text.toString().trim().trimEnd('/')
            testHealth(baseUrl)
        }

        nfcAdapter = NfcAdapter.getDefaultAdapter(this)
        if (nfcAdapter == null) {
            tvNfcStatus.text = "❌ Thiết bị này không hỗ trợ NFC."
        } else if (nfcAdapter?.isEnabled == false) {
            tvNfcStatus.text = "⚠️ NFC đang tắt. Hãy bật NFC trong Cài đặt điện thoại."
        } else {
            tvNfcStatus.text = "🟢 NFC sẵn sàng! Chạm thẻ sinh viên vào mặt lưng điện thoại."
        }
    }

    override fun onResume() {
        super.onResume()
        val flags = NfcAdapter.FLAG_READER_NFC_A or
            NfcAdapter.FLAG_READER_NFC_B or
            NfcAdapter.FLAG_READER_NFC_F or
            NfcAdapter.FLAG_READER_NFC_V or
            NfcAdapter.FLAG_READER_NO_PLATFORM_SOUNDS
        nfcAdapter?.enableReaderMode(this, this, flags, null)
    }

    override fun onPause() {
        super.onPause()
        nfcAdapter?.disableReaderMode(this)
    }

    override fun onDestroy() {
        super.onDestroy()
        executor.shutdown()
    }

    override fun onTagDiscovered(tag: Tag?) {
        if (tag == null) return
        val uidHex = tag.id.joinToString("") { "%02X".format(it) }
        val ndefText = readNdefText(tag)
        val baseUrl = edtServerUrl.text.toString().trim().trimEnd('/')

        runOnUiThread {
            tvLastCard.text = "Đang gửi thẻ...\nUID: $uidHex\nNDEF: ${ndefText.ifEmpty { "(trống)" }}"
        }
        sendScanToBridge(baseUrl, uidHex, ndefText)
    }

    private fun readNdefText(tag: Tag): String {
        val ndef = Ndef.get(tag) ?: return ""
        return try {
            ndef.connect()
            val msg: NdefMessage? = ndef.ndefMessage
            val sb = StringBuilder()
            msg?.records?.forEach { rec ->
                val payload = rec.payload
                if (payload.isNotEmpty()) {
                    val status = payload[0].toInt()
                    val langLen = status and 0x3F
                    if (payload.size > 1 + langLen) {
                        val text = String(payload, 1 + langLen, payload.size - 1 - langLen, Charset.forName("UTF-8"))
                        sb.append(text).append(' ')
                    }
                }
            }
            sb.toString().trim()
        } catch (_e: Exception) {
            ""
        } finally {
            try {
                ndef.close()
            } catch (_e: Exception) {
            }
        }
    }

    private fun isValidServerUrl(url: String): Boolean =
        url.startsWith("http://") || url.startsWith("https://")

    private fun HttpURLConnection.applySecurityHeaders() {
        if (BuildConfig.NFC_BRIDGE_TOKEN.isNotBlank()) {
            setRequestProperty("X-Bridge-Token", BuildConfig.NFC_BRIDGE_TOKEN)
        }
    }

    private fun testHealth(baseUrl: String) {
        if (!isValidServerUrl(baseUrl)) {
            tvNfcStatus.text = "❌ URL không hợp lệ (chỉ chấp nhận http:// hoặc https://)."
            return
        }
        executor.execute {
            try {
                val conn = (URL("$baseUrl/health").openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 4000
                    readTimeout = 4000
                    applySecurityHeaders()
                }
                val code = conn.responseCode
                conn.disconnect()
                runOnUiThread {
                    tvNfcStatus.text = if (code in 200..299) {
                        "🟢 Kết nối thành công tới $baseUrl"
                    } else {
                        "⚠️ Server phản hồi HTTP $code"
                    }
                }
            } catch (e: Exception) {
                runOnUiThread {
                    tvNfcStatus.text = "❌ Không kết nối được: ${e.message}"
                }
            }
        }
    }

    private fun sendScanToBridge(baseUrl: String, uid: String, ndefText: String) {
        if (!isValidServerUrl(baseUrl)) {
            runOnUiThread {
                tvLastCard.text = "❌ URL không hợp lệ (chỉ chấp nhận http:// hoặc https://)."
            }
            return
        }
        executor.execute {
            try {
                val payload = JSONObject().apply {
                    put("uid", uid)
                    put("ndef", ndefText)
                    put("source", "android-app")
                }.toString()

                val conn = (URL("$baseUrl/api/nfc/scan").openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    setRequestProperty("Content-Type", "application/json; charset=UTF-8")
                    doOutput = true
                    connectTimeout = 4000
                    readTimeout = 4000
                    applySecurityHeaders()
                }
                OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                    writer.write(payload)
                }
                val code = conn.responseCode
                val body = BufferedReader(InputStreamReader(
                    if (code in 200..299) conn.inputStream else conn.errorStream
                )).use { it.readText() }
                conn.disconnect()

                runOnUiThread {
                    if (code in 200..299) {
                        tvLastCard.text = "✅ Đã gửi thành công!\nUID: $uid\nNDEF: ${ndefText.ifEmpty { "(trống)" }}"
                    } else {
                        tvLastCard.text = "❌ Lỗi HTTP $code: $body"
                    }
                }
            } catch (e: Exception) {
                runOnUiThread {
                    tvLastCard.text = "❌ Gửi thất bại: ${e.message}"
                }
            }
        }
    }
}
