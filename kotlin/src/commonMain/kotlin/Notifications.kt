package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex

data class AppNotification(
  val id: String,
  val title: String,
  val createdAtMillis: Long,
  val type: String = "",
  val body: String = "",
  val read: Boolean = false,
  val actionUrl: String? = null,
  val avatar: String? = null,
  val metadata: Map<String, Any?> = emptyMap(),
)

data class NotificationFilter(
  val type: String? = null,
  val read: Boolean? = null,
)

data class FetchOptions(
  val cursor: String? = null,
  val limit: Int = 20,
  val filter: NotificationFilter? = null,
)

data class Page<T>(
  val items: List<T>,
  val hasMore: Boolean,
  val nextCursor: String? = null,
  val total: Int? = null,
)

data class NotificationState(
  val notifications: List<AppNotification> = emptyList(),
  val unreadCount: Int = 0,
  val loading: Boolean = false,
  val hasMore: Boolean = true,
  val lastError: Exception? = null,
)

data class NotificationOptions(
  val fetchNotifications: suspend (FetchOptions) -> Page<AppNotification>,
  val fetchUnreadCount: suspend () -> Int,
  val markAsRead: suspend (String) -> Unit,
  val markAllAsRead: suspend () -> Unit,
  val onNotification: (AppNotification) -> Unit = {},
  val pollIntervalMillis: Long = 0,
  val realtime: ((String) -> Flow<AppNotification>)? = null,
  val realtimeEvent: String = "notification",
)

interface NotificationFeed {
  val state: StateFlow<NotificationState>

  suspend fun refresh()

  suspend fun loadMore()

  suspend fun markAsRead(id: String)

  suspend fun markAllAsRead()

  fun onUpdate(handler: (NotificationState) -> Unit)

  fun offUpdate(handler: (NotificationState) -> Unit)

  fun destroy()
}

fun interface NotificationProvider {
  fun createNotificationCenter(
    scope: CoroutineScope,
    options: NotificationOptions,
  ): NotificationFeed
}

/** Use the UI scope for delivery, subscription and lifecycle operations. */
class DefaultNotifications(
  private val pageSize: Int = 20,
  private val refreshUnreadOnPoll: Boolean = true,
) : NotificationProvider {
  override fun createNotificationCenter(
    scope: CoroutineScope,
    options: NotificationOptions,
  ): NotificationFeed =
    object : NotificationFeed {
      private val current = MutableStateFlow(NotificationState())
      override val state: StateFlow<NotificationState> = current
      private val listeners = mutableSetOf<(NotificationState) -> Unit>()
      private val loading = Mutex()
      private var cursor: String? = null
      private var disposed = false
      private val realtime =
        options.realtime?.invoke(options.realtimeEvent)?.let { incoming ->
          scope.launch {
            incoming.collect { item ->
              val old = current.value
              if (!disposed && old.notifications.none { it.id == item.id }) {
                publish(old.copy(notifications = listOf(item) + old.notifications, unreadCount = old.unreadCount + if (item.read) 0 else 1))
                options.onNotification(item)
              }
            }
          }
        }
      private val polling =
        if (options.pollIntervalMillis > 0) {
          scope.launch {
            while (isActive) {
              delay(options.pollIntervalMillis)
              fetch(refresh = false, poll = true)
            }
          }
        } else {
          null
        }

      private fun publish(next: NotificationState) {
        if (disposed) return
        current.value = next
        listeners.toList().forEach { it(next) }
      }

      private suspend fun fetch(
        refresh: Boolean,
        poll: Boolean,
      ) {
        if (disposed || (!poll && !refresh && !state.value.hasMore) || !loading.tryLock()) return
        val before = state.value
        try {
          if (!poll) publish(before.copy(loading = true))
          val (page, count) =
            coroutineScope {
              val unread = if (refresh || (poll && refreshUnreadOnPoll)) async { options.fetchUnreadCount() } else null
              val page = options.fetchNotifications(FetchOptions(if (refresh || poll) null else cursor, pageSize))
              page to unread?.await()
            }
          if (disposed) return
          val now = state.value
          val recent = now.notifications.filterNot { n -> before.notifications.any { it.id == n.id } }
          val newItems = page.items.distinctBy { it.id }.filterNot { n -> now.notifications.any { it.id == n.id } }
          val items =
            when {
              refresh -> (recent + page.items).distinctBy { it.id }
              poll -> newItems + now.notifications
              else -> now.notifications + newItems
            }
          if (!poll) cursor = page.nextCursor
          publish(NotificationState(items, count ?: now.unreadCount, hasMore = if (poll) now.hasMore else page.hasMore))
          if (poll) newItems.forEach(options.onNotification)
        } catch (cancelled: CancellationException) {
          publish(state.value.copy(loading = false))
          throw cancelled
        } catch (error: Exception) {
          publish(state.value.copy(loading = false, lastError = error))
        } finally {
          loading.unlock()
        }
      }

      override suspend fun refresh() = fetch(refresh = true, poll = false)

      override suspend fun loadMore() = fetch(refresh = false, poll = false)

      override suspend fun markAsRead(id: String) {
        if (disposed) return
        options.markAsRead(id)
        val now = state.value
        if (now.notifications.none { it.id == id && !it.read }) return
        publish(
          now.copy(
            notifications =
              now.notifications.map {
                if (it.id ==
                  id
                ) {
                  it.copy(read = true)
                } else {
                  it
                }
              },
            unreadCount = (now.unreadCount - 1).coerceAtLeast(0),
          ),
        )
      }

      override suspend fun markAllAsRead() {
        if (disposed) return
        options.markAllAsRead()
        publish(state.value.copy(notifications = state.value.notifications.map { it.copy(read = true) }, unreadCount = 0))
      }

      override fun onUpdate(handler: (NotificationState) -> Unit) {
        if (!disposed) listeners.add(handler)
      }

      override fun offUpdate(handler: (NotificationState) -> Unit) {
        listeners.remove(handler)
      }

      override fun destroy() {
        disposed = true
        realtime?.cancel()
        polling?.cancel()
        listeners.clear()
        current.value = NotificationState(hasMore = false)
      }
    }
}
