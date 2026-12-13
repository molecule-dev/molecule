package dev.molecule
import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Test
import java.net.InetSocketAddress
import java.net.URLDecoder
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class StatusDashboardTest {
  private val incident = """{"id":"outage","serviceId":"svc","title":"Delayed","severity":"major","status":"monitoring",
 "startedAt":"start","createdAt":"start","updatedAt":"now"}"""
  private val status = """{"status":"degraded","activeIncidents":[$incident],"lastUpdated":"now",
 "services":[{"id":"svc","url":"https://example.test","name":"API","status":"down","latencyMs":25.5}]}"""

  @Test fun liveHttpAppliesFiltersHeaderOverridesAndEndpointErrorPolicies() {
    val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    val requests = ConcurrentLinkedQueue<String>()
    server.createContext("/") { exchange ->
      exchange.use {
        val uri = it.requestURI
        requests.add(
          listOf(it.requestMethod, URLDecoder.decode(uri.toASCIIString(), "UTF-8"), it.requestHeaders.getFirst("X-Site")).joinToString("|"),
        )
        val response =
          when (uri.path) {
            "/api/status" -> status
            "/api/status/incidents" -> """{"incidents":[$incident]}"""
            "/api/status/uptime" ->
              """{"uptime":[{"serviceId":"svc","serviceName":"API","windows":[
 {"window":"24h","uptimePct":90.5,"uptime":0,"totalChecks":100,"upChecks":91,"avgLatencyMs":120}]}]}"""
            else -> "{}"
          }.encodeToByteArray()
        it.sendResponseHeaders(if (uri.path.startsWith("/api/"))200 else 503, response.size.toLong())
        it.responseBody.write(response)
      }
    }
    server.start()
    try {
      runBlocking {
        HttpClient().use { client ->
          val origin = "http://127.0.0.1:${server.address.port}"
          val provider = HttpStatusDashboard(client, origin, mapOf("X-Site" to "fallback"))
          val config = StatusDashboardConfig("$origin/api/", headers = mapOf("X-Site" to "custom"))
          val snapshot = provider.fetchStatus(config)
          assertEquals(ServiceStatus.Degraded, snapshot.status)
          assertEquals(ServiceStatus.Down, snapshot.services.single().status)
          assertEquals(25.5, snapshot.services.single().latencyMs)
          assertEquals(IncidentSeverity.Major, snapshot.activeIncidents.single().severity)
          assertEquals(snapshot.activeIncidents, provider.fetchIncidents(config, IncidentStatus.Monitoring, 3))
          val window =
            provider
              .fetchUptime(config, "a + b&c")
              .single()
              .windows
              .single()
          assertEquals(UptimePeriod.Day, window.window)
          assertEquals(90.5, window.uptimePct)
          assertEquals("GET|/api/status|custom", requests.remove())
          assertEquals("GET|/api/status/incidents?status=monitoring&limit=3|custom", requests.remove())
          assertEquals("GET|/api/status/uptime?serviceId=a + b&c|custom", requests.remove())
          val fallback = StatusDashboardConfig()
          assertTrue(provider.fetchUptime(fallback).isEmpty())
          assertTrue(provider.fetchIncidents(fallback).isEmpty())
          assertEquals(
            "Failed to fetch status: HTTP 503",
            assertFailsWith<IllegalStateException> { provider.fetchStatus(fallback) }.message,
          )
          assertTrue(requests.all { it.endsWith("|fallback") })
        }
      }
    } finally {
      server.stop(0)
    }
  }

  @Test fun independentPollersRetryRecoverAndStop() {
    val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    val requests = AtomicInteger()
    server.createContext("/status") { exchange ->
      exchange.use {
        val response = status.encodeToByteArray()
        it.sendResponseHeaders(if (requests.incrementAndGet() == 1)503 else 200, response.size.toLong())
        it.responseBody.write(response)
      }
    }
    server.start()
    try {
      runBlocking {
        val client = moleculeHttpClient()
        try {
          val base = "http://127.0.0.1:${server.address.port}"
          val provider = appRegistry(MemoryStorage(), client, base, false).getProvider(statusDashboardKey)
          val first = CompletableDeferred<SystemStatus>()
          val second = CompletableDeferred<SystemStatus>()
          var a = 0
          var b = 0
          val config = StatusDashboardConfig(pollIntervalMs = 25)
          val stop =
            provider.startPolling(this, config) {
              a++
              first.complete(it)
            }
          try {
            withTimeout(10000) { assertEquals(ServiceStatus.Degraded, first.await().status) }
            assertTrue(requests.get() >= 2)
            stop()
            val before = a
            provider.startPolling(this, config) {
              b++
              second.complete(it)
            }
            withTimeout(10000) { second.await() }
            provider.stopPolling()
            val after = b
            delay(100)
            assertEquals(before, a)
            assertEquals(after, b)
          } finally {
            provider.stopPolling()
          }
        } finally {
          client.close()
        }
      }
    } finally {
      server.stop(0)
    }
  }
}
