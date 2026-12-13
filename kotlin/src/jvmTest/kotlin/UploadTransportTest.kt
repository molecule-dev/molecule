package dev.molecule
import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.http.HttpMethod
import kotlinx.coroutines.runBlocking
import org.junit.Test
import java.net.InetSocketAddress
import java.util.concurrent.atomic.AtomicReference
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class UploadTransportTest {
  @Test fun patchSendsCustomHeadersMultipartFieldsAndParsesServerResult() {
    val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    val request = AtomicReference("")
    server.createContext("/upload") { exchange ->
      exchange.use {
        request.set(
          listOf(it.requestMethod, it.requestHeaders.getFirst("X-Album"), it.requestBody.readBytes().decodeToString()).joinToString("|"),
        )
        val response = "uploaded".encodeToByteArray()
        it.sendResponseHeaders(201, response.size.toLong())
        it.responseBody.write(response)
      }
    }
    server.start()
    try {
      runBlocking {
        HttpClient().use { client ->
          val dest =
            UploadDestination(
              "http://127.0.0.1:${server.address.port}/upload",
              HttpMethod.Patch,
              "attachment",
              mapOf("X-Album" to "my-album"),
              mapOf("tag" to "demo"),
            )
          val data = "new content".encodeToByteArray()
          val result = KtorUploadTransport(client).send(dest, PickedFile("note.txt", data.size.toLong(), "text/plain") { data }, data) {}
          assertEquals("uploaded", result)
          assertTrue(request.get().startsWith("PATCH|my-album|"))
          for (part in listOf("attachment", "note.txt", "tag", "demo", "new content"))assertTrue(part in request.get())
        }
      }
    } finally {
      server.stop(0)
    }
  }
}
