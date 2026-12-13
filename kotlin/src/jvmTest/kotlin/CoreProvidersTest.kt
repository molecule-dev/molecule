package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertSame
import kotlin.test.assertTrue

class CoreProvidersTest {
  @Test fun applicationBindsItsSelectedQueryRoutingAndTransportServices() {
    val client = moleculeHttpClient()
    try {
      val services = appRegistry(MemoryStorage(), client, "https://example.test/api", false)
      assertSame(composeCalendar, services.getProvider(calendarKey))
      assertSame(NativeForms, services.getProvider(formKey))
      assertTrue(services.getProvider(statusDashboardKey) is HttpStatusDashboard)
      assertTrue(services.getProvider(dragDropKey) is DragContext)
      assertTrue(services.isBonded(uploadProviderKey))
      assertSame(MemoryQueries, services.getProvider(Services.query))
      assertSame(ComposeMarkdown, services.getProvider(markdownKey))
      assertSame(composeMaps, services.getProvider(mapKey))
      assertTrue(services.getProvider(Services.http) is KtorTransport)
      assertTrue(services.isBonded(Services.auth))
      assertTrue(services.isBonded(Services.realtime))
      assertTrue(services.isBonded(navigationKey))
      assertEquals(LogLevel.Info, services.getProvider(Services.logger).level)
    } finally {
      client.close()
    }
  }
}
