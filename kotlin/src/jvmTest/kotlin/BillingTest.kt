package dev.molecule
import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.cio.CIO
import kotlinx.coroutines.runBlocking
import java.net.InetSocketAddress
import java.util.concurrent.LinkedBlockingQueue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class BillingTest {
  @Test fun billingUsesApiBaseSessionAndExplicitCheckoutResult() =
    runBlocking {
      val requests = LinkedBlockingQueue<String>()
      val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
      server.createContext("/api/billing/") { exchange ->
        val path = exchange.requestURI.path
        val body = exchange.requestBody.reader().readText()
        val auth = exchange.requestHeaders.getFirst("Authorization")
        requests.add("${exchange.requestMethod} $path $auth $body")
        val response =
          when (path.substringAfterLast('/')) {
            "tiers" ->
              """{"data":[{"key":"pro","name":"Pro","prices":[{"period":"month","price":"25","stripePriceId":"p"}],
 "limits":{"seats":3}}]}"""
            "status" -> """{"name":"Pro","planKey":"pro","category":"user","isFree":false,"limits":{"seats":3}}"""
            "checkout" ->
              when {
                "redirect" in body -> """{"checkoutUrl":"https://example.org/checkout"}"""
                "bad" in body -> """{"checkoutUrl":"//other.example.org"}"""
                else -> """{"updated":true}"""
              }
            else -> """{"canceled":true}"""
          }.encodeToByteArray()
        exchange.sendResponseHeaders(200, response.size.toLong())
        exchange.responseBody.use { it.write(response) }
      }
      server.start()
      val client = HttpClient(CIO)
      try {
        val billing = HttpBilling(KtorTransport(client, "http://127.0.0.1:${server.address.port}/api")) { "demo" }
        assertEquals(
          "p",
          billing
            .tiers()
            .single()
            .prices
            .single()
            .stripePriceId,
        )
        assertEquals("GET /api/billing/tiers Bearer demo ", requests.remove())
        assertEquals("pro", billing.status().planKey)
        assertEquals("GET /api/billing/status Bearer demo ", requests.remove())
        assertEquals(Checkout.Updated(null), billing.checkout("p"))
        assertEquals("""POST /api/billing/checkout Bearer demo {"priceId":"p"}""", requests.remove())
        assertEquals(Checkout.Redirect("https://example.org/checkout"), billing.checkout("redirect"))
        assertFailsWith<IllegalStateException> { billing.checkout("bad") }
        assertTrue(billing.cancel())
        assertEquals("POST /api/billing/cancel Bearer demo {}", requests.last())
        for (target in listOf(
          "javascript:alert(1)",
          "/\\evil",
          "//evil",
          "xhttps://example.org",
          "https://u:p@example.org/",
          "/x\n/y",
        )) {
          assertNull(checkoutTarget(target))
        }
        assertEquals("/plans/updated", checkoutTarget("/plans/updated"))
      } finally {
        client.close()
        server.stop(0)
      }
    }
}
