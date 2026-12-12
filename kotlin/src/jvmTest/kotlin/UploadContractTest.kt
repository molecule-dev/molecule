package dev.molecule

import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.http.ContentType
import kotlinx.coroutines.runBlocking
import org.junit.Test
import java.net.InetSocketAddress
import java.util.concurrent.atomic.AtomicReference
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class UploadContractTest {
  @Test
  fun multipartUploadValidatesFileAndReportsTransferredBytes() {
    val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    val received = AtomicReference("")
    server.createContext("/upload") { exchange ->
      exchange.use {
        val body = it.requestBody.readBytes().decodeToString()
        received.set(body)
        it.sendResponseHeaders(201, -1)
      }
    }
    server.start()
    try {
      val url = "http://127.0.0.1:${server.address.port}/upload"
      runBlocking {
        HttpClient().use { client ->
          val mime = ContentType.Text.Plain
          val upload = UploadClient(client, 64, setOf(mime))
          val bytes = "document contents".encodeToByteArray()
          for (invalid in listOf("bad\nname", "../private", "a\\b", "quote\"")) {
            assertFailsWith<IllegalArgumentException> { upload.upload(url, invalid, mime, bytes) { _, _ -> } }
          }
          assertFailsWith<IllegalArgumentException> { upload.upload(url, "empty", mime, byteArrayOf()) { _, _ -> } }
          assertFailsWith<IllegalArgumentException> { upload.upload(url, "large", mime, ByteArray(65)) { _, _ -> } }
          assertEquals("", received.get())
          var transferred = 0L
          upload.upload(url, "sample.txt", mime, bytes) { sent, _ -> transferred = sent }
          val body = received.get()
          assertTrue(body.contains("filename=\"sample.txt\""))
          assertTrue(body.contains("document contents"))
          assertEquals(body.encodeToByteArray().size.toLong(), transferred)
        }
      }
    } finally {
      server.stop(0)
    }
  }
}
