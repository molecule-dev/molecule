@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

enum class InboxFilter(
  val query: String,
) {
  All(""),
  Unread("&read=false"),
  Mentions("&type=mention"),
}

private val notificationIcons =
  mapOf(
    "system" to "campaign",
    "message" to "chat",
    "mention" to "alternate_email",
    "alert" to "priority_high",
    "reminder" to "schedule",
    "comment" to "mode_comment",
    "follow" to "person_add",
    "like" to "favorite",
    "invite" to "mail",
    "payment" to "payments",
    "shipment" to "local_shipping",
    "status" to "info",
  )

private fun JsonObject.notificationRow(): FeedItem {
  val link = (get("data") as? JsonObject)?.get("href") as? JsonPrimitive
  return FeedItem(
    getValue("id").jsonPrimitive.content,
    getValue("title").jsonPrimitive.content,
    getValue("body").jsonPrimitive.content,
    getValue("createdAt").jsonPrimitive.content,
    link
      ?.takeIf {
        it.isString &&
          it.content.isNotEmpty()
      }?.content,
    !getValue("read").jsonPrimitive.boolean,
  )
}

data class InboxPage(
  val rows: List<FeedItem>,
  val total: Int,
  val types: Map<String, String>,
)

class NotificationsApi(
  private val transport: Transport,
  private val endpoint: String = "notifications",
  private val markEndpoint: String = "notifications/read-all",
  private val token: () -> String? = { null },
) {
  suspend fun page(
    filter: InboxFilter,
    offset: Int,
    limit: Int,
  ): InboxPage {
    require(offset >= 0 && limit > 0)
    val separator = if ('?' in endpoint)'&' else '?'
    val result = transport.send("GET", "${endpoint}${separator}limit=$limit&offset=$offset${filter.query}", null, token()).data
    val records = result.getValue("items").jsonArray.map { it.jsonObject }
    return InboxPage(
      records.map { it.notificationRow() },
      result.getValue("total").jsonPrimitive.int,
      records.associate {
        it.getValue("id").jsonPrimitive.content to
          it.getValue("type").jsonPrimitive.content
      },
    )
  }

  suspend fun markAllRead() {
    transport.send("POST", markEndpoint, null, token())
  }
}

@Composable
fun MoleculeNotificationsPage(
  api: NotificationsApi,
  pageSize: Int = 20,
  typeIcons: Map<String, String> = emptyMap(),
  navigate: (String) -> Unit,
) {
  require(pageSize > 0)
  var filter by remember(api) { mutableStateOf(InboxFilter.All) }
  var offset by remember(api, pageSize) { mutableStateOf(0) }
  var reload by remember(api) { mutableStateOf(0) }
  var marking by remember(api) { mutableStateOf(false) }
  var result by remember(api, filter, offset, pageSize, reload) { mutableStateOf<InboxPage?>(null) }
  var failed by remember(api, filter, offset, pageSize, reload) { mutableStateOf(false) }
  val scope = rememberCoroutineScope()
  val symbols by produceState<GlyphSet?>(null) { value = SymbolFace.Material.load() }
  LaunchedEffect(api, filter, offset, pageSize, reload) {
    try {
      result = api.page(filter, offset, pageSize)
    } catch (
      cancelled: CancellationException,
    ) {
      throw cancelled
    } catch (_: Exception) {
      failed = true
    }
  }
  val page = result
  val count = page?.rows?.count { it.unread } ?: 0
  val gap = LocalTokens.current.gap
  val label = t("notificationsPage.filterAriaLabel", "Filter notifications")
  Column(verticalArrangement = Arrangement.spacedBy(gap)) {
    Text(t("notificationsPage.title", "Notifications"), style = MaterialTheme.typography.titleLarge)
    if (count > 0) {
      TextButton(onClick = {
        marking = true
        scope.launch {
          try {
            api.markAllRead()
          } catch (cancelled: CancellationException) {
            throw cancelled
          } catch (_: Exception) {
            // Reconcile best-effort writes with the server, including lost responses.
          } finally {
            marking = false
          }
          reload++
        }
      }, enabled = !marking) { Text(t("notificationsPage.markAllRead", "Mark {{count}} as read", mapOf("count" to count.toString()))) }
    }
    Row(Modifier.semantics { contentDescription = label }, horizontalArrangement = Arrangement.spacedBy(gap)) {
      InboxFilter.entries.forEach { option ->
        val text =
          when (option) {
            InboxFilter.All -> t("notificationsPage.filterAll", "All")
            InboxFilter.Unread -> t("notificationsPage.filterUnread", "Unread")
            InboxFilter.Mentions -> t("notificationsPage.filterMentions", "Mentions")
          }
        FilterChip(filter == option, {
          filter = option
          offset = 0
        }, { Text(text) })
      }
    }
    when {
      failed -> {
        Text(t("notificationsPage.error", "Could not load notifications."), color = MaterialTheme.colorScheme.error)
        TextButton({ reload++ }) { Text(t("notifications.retry", "Retry")) }
      }
      page == null -> Text(t("notificationsPage.loading", "Loading notifications…"))
      page.rows.isEmpty() -> {
        Text(t("notificationsPage.emptyTitle", "You’re all caught up"))
        Text(t("notificationsPage.emptyBody", "New notifications will appear here."))
      }
      else -> {
        val rows =
          page.rows.map { row ->
            val type = page.types[row.id]
            val icon = typeIcons[type] ?: notificationIcons[type] ?: "notifications"
            row.copy(icon = { symbols?.let { MoleculeGlyph(it, icon) } })
          }
        MoleculeNotificationFeed(rows, label = t("notificationsPage.feedAriaLabel", "Notifications"), navigate = navigate)
      }
    }
    if (page != null && (page.total > pageSize || offset > 0)) {
      val pages = (page.total - 1).coerceAtLeast(0) / pageSize + 1
      val pagination = t("notificationsPage.paginationAriaLabel", "Pagination")
      Row(Modifier.semantics { contentDescription = pagination }, verticalAlignment = Alignment.CenterVertically) {
        TextButton(
          { offset = (offset - pageSize).coerceAtLeast(0) },
          enabled = offset > 0,
        ) { Text(t("notificationsPage.prev", "Previous")) }
        Text(
          t(
            "notificationsPage.pageOf",
            "Page {{current}} of {{total}}",
            mapOf(
              "current" to (offset / pageSize + 1).toString(),
              "total" to pages.toString(),
            ),
          ),
        )
        TextButton({ offset += pageSize }, enabled = offset < page.total - pageSize) { Text(t("notificationsPage.next", "Next")) }
      }
    }
  }
}
