package dev.molecule

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class NotificationsTest {
  private val first = AppNotification("1", "Welcome", 10)
  private val second = AppNotification("2", "Alert", 20)
  private val third = AppNotification("3", "Update", 30)

  @Test
  fun paginationEventsAndReadState() =
    runBlocking {
      val registry = Registry()
      assertFailsWith<IllegalStateException> { registry.getProvider(Services.notifications) }
      registry.setProvider(Services.notifications, DefaultNotifications(pageSize = 2))
      assertTrue(registry.isBonded(Services.notifications))
      val calls = mutableListOf<FetchOptions>()
      val incoming = Channel<AppNotification>(Channel.UNLIMITED)
      val delivered = mutableListOf<String>()
      val reads = mutableListOf<String>()
      var fail = true
      val options =
        NotificationOptions(
          fetchNotifications = { query ->
            calls.add(query)
            if (fail) error("offline")
            if (query.cursor == null) Page(listOf(first), true, "cursor") else Page(listOf(first, second), false)
          },
          fetchUnreadCount = { 2 },
          markAsRead = { reads.add(it) },
          markAllAsRead = { reads.add("all") },
          onNotification = { delivered.add(it.id) },
          realtime = { event ->
            assertEquals("inbox", event)
            incoming.receiveAsFlow()
          },
          realtimeEvent = "inbox",
        )
      val feed = registry.getProvider(Services.notifications).createNotificationCenter(this, options)
      val changes = mutableListOf<Boolean>()
      val observe: (NotificationState) -> Unit = { changes.add(it.loading) }
      feed.onUpdate(observe)
      feed.refresh()
      assertNotNull(feed.state.value.lastError)
      assertFalse(feed.state.value.loading)
      fail = false
      feed.refresh()
      assertNull(feed.state.value.lastError)
      assertEquals(listOf(true, false, true, false), changes)
      feed.offUpdate(observe)
      feed.loadMore()
      feed.loadMore()
      assertEquals(3, calls.size)
      assertEquals(FetchOptions("cursor", 2), calls.last())
      assertEquals(listOf(first, second), feed.state.value.notifications)
      assertFalse(feed.state.value.hasMore)
      incoming.send(third)
      incoming.send(third)
      yield()
      assertEquals(listOf("3"), delivered)
      assertEquals(3, feed.state.value.unreadCount)
      assertEquals(
        third,
        feed.state.value.notifications
          .first(),
      )
      feed.markAsRead("1")
      feed.markAsRead("1")
      assertEquals(2, feed.state.value.unreadCount)
      feed.markAllAsRead()
      assertEquals(listOf("1", "1", "all"), reads)
      assertTrue(
        feed.state.value.notifications
          .all { it.read },
      )
      assertEquals(0, feed.state.value.unreadCount)
      assertEquals(4, changes.size)
      feed.destroy()
      feed.destroy()
      feed.refresh()
      feed.markAsRead("2")
      incoming.send(second)
      yield()
      assertEquals(NotificationState(hasMore = false), feed.state.value)
      assertEquals(3, calls.size)
      assertEquals(3, reads.size)
      assertTrue(incoming.close())
    }

  @Test
  fun pollingDeduplicatesAndStopsOnDestroy() =
    runBlocking {
      val received = CompletableDeferred<Unit>()
      var calls = 0
      var delivered = 0
      val options =
        NotificationOptions(
          fetchNotifications = {
            calls++
            Page(listOf(first), false)
          },
          fetchUnreadCount = {
            if (calls >= 2) received.complete(Unit)
            5
          },
          markAsRead = {},
          markAllAsRead = {},
          onNotification = { delivered++ },
          pollIntervalMillis = 5,
        )
      val feed = DefaultNotifications().createNotificationCenter(this, options)
      try {
        withTimeout(5000) { received.await() }
        assertEquals(1, delivered)
        assertEquals(5, feed.state.value.unreadCount)
        assertEquals(listOf(first), feed.state.value.notifications)
      } finally {
        feed.destroy()
      }
      assertTrue(
        feed.state.value.notifications
          .isEmpty(),
      )
    }
}
