@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.molecule
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AnalyticsTest {
  @Test fun trackingRequiresOptInAndLogoutResetsIdentityBeforeTheNextPage() =
    runTest {
      val sink = mutableListOf<Event>()
      val registry = Registry()
      val provider = LocalAnalytics { sink.add(it) }
      registry.bond(Services.analytics, provider)
      val signals = MutableSharedFlow<TrackingSignal>()
      val stop = registry.trackSignals(this, signals)
      runCurrent()
      signals.emit(TrackingSignal.SignedIn(Account("42", "user@example.test", "Test")))
      signals.emit(TrackingSignal.Lifecycle("active", "active"))
      signals.emit(TrackingSignal.Lifecycle("active", "background"))
      signals.emit(TrackingSignal.DeepLink("/invite?token=hidden"))
      signals.emit(TrackingSignal.SignedOut)
      signals.emit(TrackingSignal.Route("/login"))
      runCurrent()
      stop()
      signals.emit(TrackingSignal.AuthFailure("ignored"))
      assertTrue(sink.isEmpty())
      provider.flush()
      assertEquals(listOf("42", "auth.login", "app.foreground", "deeplink.open", "auth.logout", "/login"), sink.map { it.name })
      assertEquals("42", sink[4].attributes["userId"])
      assertNull(sink.last().attributes["userId"])
      assertFalse(sink.toString().contains("hidden"))
    }

  @Test fun anonymousLoginPushAndRequestSignalsSurviveProviderFailure() =
    runTest {
      val events = mutableListOf<Event>()
      val local = LocalAnalytics { events.add(it) }
      val registry = Registry()
      val analytics =
        object : AnalyticsProvider by local {
          override suspend fun track(event: AnalyticsEvent) {
            if (event.name == "push.received") error("offline")
            local.track(event)
          }
        }
      registry.bond(Services.analytics, analytics)
      val errors = mutableListOf<Exception>()
      registry.trackSignals(
        this,
        flowOf(
          TrackingSignal.SignedIn(Account("1", "user@example.test", "Example"), true),
          TrackingSignal.PushReceived("1", "Reminder", true),
          TrackingSignal.PushAction("1", "Reminder", "open"),
          TrackingSignal.RequestError(500, "GET", "/help?auth=hidden", "retry"),
        ),
        identity = { null },
        onError = { errors.add(it) },
      )
      runCurrent()
      analytics.group("test", JsonObject(emptyMap()))
      analytics.flush()
      assertEquals(listOf("auth.register", "push.tapped", "http.error", "test"), events.map { it.name })
      assertTrue(events.first().attributes.isEmpty())
      assertEquals("offline", errors.single().message)
      assertFalse(events.toString().contains("hidden"))
    }
}
