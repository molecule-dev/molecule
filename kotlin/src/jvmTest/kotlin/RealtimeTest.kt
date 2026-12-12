package dev.molecule

import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.java_websocket.WebSocket
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.server.WebSocketServer
import java.net.InetSocketAddress
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class RealtimeTest {
  @Test
  fun desktopClientExchangesMessagesWithLocalWebSocket() {
    val ready = CompletableFuture<Int>()
    val server =
      object : WebSocketServer(InetSocketAddress("127.0.0.1", 0), 1) {
        override fun onStart() {
          ready.complete(port)
        }

        override fun onOpen(
          conn: WebSocket,
          handshake: ClientHandshake,
        ) = Unit

        override fun onClose(
          conn: WebSocket,
          code: Int,
          reason: String,
          remote: Boolean,
        ) = Unit

        override fun onMessage(
          conn: WebSocket,
          message: String,
        ) {
          conn.send("received: $message")
        }

        override fun onError(
          conn: WebSocket?,
          exception: Exception,
        ) {
          ready.completeExceptionally(exception)
        }
      }
    server.start()
    try {
      val port = ready.get(15, TimeUnit.SECONDS)
      moleculeHttpClient().use { client ->
        val services = appRegistry(MemoryStorage(), client, "http://127.0.0.1:$port/api", false)
        val realtime = services.getProvider(Services.realtime)
        val reply =
          runBlocking {
            withTimeout(15000) { realtime.messages("ws://127.0.0.1:$port/channel", flowOf("hello")).first() }
          }
        assertEquals("received: hello", reply)
        assertTrue(services.isBonded(treeViewKey))
        assertTrue(services.isBonded(Services.notifications))
      }
    } finally {
      server.stop(2000)
    }
  }
}
