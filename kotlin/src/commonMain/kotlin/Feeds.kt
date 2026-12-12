@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import kotlin.math.abs
import kotlin.time.Clock
import kotlin.time.Instant

@Composable
private fun Initials(name: String) {
  val letters =
    name
      .trim()
      .split(Regex("\\s+"))
      .take(2)
      .joinToString("") { it.take(1) }
      .uppercase()
  Box(
    Modifier.size(LocalTokens.current.control).background(MaterialTheme.colorScheme.secondaryContainer, CircleShape),
    contentAlignment = Alignment.Center,
  ) {
    Text(letters, color = MaterialTheme.colorScheme.onSecondaryContainer)
  }
}

data class LeaderboardEntry(
  val rank: Int,
  val name: String,
  val score: String,
  val rankDelta: Int = 0,
  val subtitle: String? = null,
  val isMe: Boolean = false,
  val avatar: (@Composable () -> Unit)? = null,
)

@Composable
fun MoleculeLeaderboardRow(
  entry: LeaderboardEntry,
  onClick: (() -> Unit)? = null,
) {
  val tokens = LocalTokens.current
  val click = if (onClick == null)Modifier else Modifier.clickable(onClick = onClick)
  val highlight = if (entry.isMe) Modifier.background(MaterialTheme.colorScheme.primaryContainer, MaterialTheme.shapes.small) else Modifier
  Row(
    Modifier
      .fillMaxWidth()
      .then(highlight)
      .then(click)
      .semantics { selected = entry.isMe }
      .padding(tokens.gap / 2),
    horizontalArrangement = Arrangement.spacedBy(tokens.gap),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Text(
      when (entry.rank) {
        1 -> "🥇"
        2 -> "🥈"
        3 -> "🥉"
        else -> "#${entry.rank}"
      },
    )
    if (entry.avatar == null) Initials(entry.name) else entry.avatar.invoke()
    Column(Modifier.weight(1f)) {
      Text(entry.name, style = MaterialTheme.typography.titleMedium)
      entry.subtitle?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
    }
    if (entry.rankDelta != 0) {
      val trend = if (entry.rankDelta > 0)Trend.Up else Trend.Down
      Text(trend.arrow + " " + abs(entry.rankDelta.toLong()), color = tokens.color(trend.tone.key))
    }
    Text(entry.score, style = MaterialTheme.typography.labelLarge)
  }
}

@Composable
fun <T> MoleculeLeaderboardList(
  items: List<T>,
  title: String? = null,
  actions: (@Composable () -> Unit)? = null,
  emptyState: (@Composable () -> Unit)? = null,
  row: @Composable (T) -> Unit,
) {
  Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    if (title != null || actions != null) {
      Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.weight(1f)) {
          if (title !=
            null
          ) {
            Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
          }
        }
        actions?.invoke()
      }
    }
    if (items.isEmpty())emptyState?.invoke() else items.forEach { row(it) }
  }
}

data class ActivityItem(
  val id: String,
  val actor: String,
  val verb: String,
  val timestamp: String,
  val target: String? = null,
  val body: String? = null,
  val avatar: (@Composable () -> Unit)? = null,
  val icon: (@Composable () -> Unit)? = null,
)

@Composable
fun MoleculeActivityFeedItem(item: ActivityItem) {
  Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    Box {
      if (item.avatar == null)Initials(item.actor) else item.avatar.invoke()
      Box(Modifier.align(Alignment.BottomEnd)) { item.icon?.invoke() }
    }
    Column(Modifier.weight(1f)) {
      Text(listOfNotNull(item.actor, item.verb, item.target).joinToString(" "))
      item.body?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
      Text(item.timestamp, style = MaterialTheme.typography.labelMedium)
    }
  }
}

@Composable
fun MoleculeActivityFeed(
  items: List<ActivityItem>,
  emptyState: (@Composable () -> Unit)? = null,
  footer: (@Composable () -> Unit)? = null,
) {
  if (items.isEmpty() && emptyState != null) {
    emptyState()
    return
  }
  Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    items.forEach { item -> key(item.id) { MoleculeActivityFeedItem(item) } }
    footer?.invoke()
  }
}

@Composable
fun MoleculeActivityFeedGroup(
  heading: String,
  items: List<ActivityItem>,
) {
  Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    Text(heading, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
    MoleculeActivityFeed(items)
  }
}

fun relativeShort(
  iso: String,
  now: Instant = Clock.System.now(),
): String {
  val instant = Instant.parseOrNull(iso) ?: return ""
  val elapsed = now - instant
  return when {
    elapsed.inWholeMinutes < 60 -> "${elapsed.inWholeMinutes.coerceAtLeast(0)}m"
    elapsed.inWholeHours < 24 -> "${elapsed.inWholeHours}h"
    else -> "${elapsed.inWholeDays}d"
  }
}

data class FeedItem(
  val id: String,
  val title: String,
  val body: String,
  val createdAt: String,
  val href: String? = null,
  val unread: Boolean = false,
  val icon: (@Composable () -> Unit)? = null,
)

@Composable
fun MoleculeNotificationFeed(
  items: List<FeedItem>,
  label: String? = null,
  now: Instant = Clock.System.now(),
  navigate: (String) -> Unit,
) {
  val gap = LocalTokens.current.gap
  val unreadLabel = t("notifications.unread", "Unread")
  Column(Modifier.semantics { if (label != null)contentDescription = label }, verticalArrangement = Arrangement.spacedBy(gap)) {
    items.forEach { item ->
      key(item.id) {
        val click = if (item.href.isNullOrEmpty())Modifier else Modifier.clickable { navigate(item.href) }
        val unread =
          if (item.unread) {
            Modifier.background(MaterialTheme.colorScheme.secondaryContainer).semantics { stateDescription = unreadLabel }
          } else {
            Modifier
          }
        Row(
          Modifier
            .fillMaxWidth()
            .then(unread)
            .then(click)
            .padding(gap),
          horizontalArrangement = Arrangement.spacedBy(gap),
        ) {
          item.icon?.invoke()
          Column(Modifier.weight(1f)) {
            Text(item.title, style = MaterialTheme.typography.titleMedium)
            Text(item.body)
          }
          Text(relativeShort(item.createdAt, now), style = MaterialTheme.typography.labelMedium)
        }
      }
    }
  }
}

data class OrderMilestone(
  val id: String,
  val label: String,
  val detail: String? = null,
  val completed: Boolean = false,
  val current: Boolean = false,
)

@Composable
fun MoleculeOrderTimeline(
  milestones: List<OrderMilestone>,
  eta: String? = null,
  orientation: Orientation = Orientation.Horizontal,
) {
  val tokens = LocalTokens.current
  val horizontal = orientation == Orientation.Horizontal
  val progress: @Composable () -> Unit = {
    milestones.forEachIndexed { index, milestone ->
      key(milestone.id) {
        val color =
          when {
            milestone.current -> "info"
            milestone.completed -> "success"
            else -> "border"
          }
        val state =
          when {
            milestone.current -> t("orderTimeline.current", "Current")
            milestone.completed -> t("orderTimeline.completed", "Completed")
            else -> t("orderTimeline.pending", "Pending")
          }
        Row(
          Modifier.semantics(mergeDescendants = true) {
            selected = milestone.current
            stateDescription = state
          },
          horizontalArrangement = Arrangement.spacedBy(tokens.gap / 2),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Box(Modifier.size(tokens.gap).background(tokens.color(color), CircleShape))
          Column {
            Text(
              milestone.label,
              style = if (milestone.current)MaterialTheme.typography.titleMedium else MaterialTheme.typography.bodyMedium,
            )
            milestone.detail?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
          }
        }
        if (index != milestones.lastIndex) {
          val line =
            if (horizontal) {
              Modifier
                .width(
                  tokens.control,
                ).height(tokens.gap / 8)
            } else {
              Modifier.width(tokens.gap / 8).height(tokens.gap)
            }
          Box(line.background(tokens.color(if (milestone.completed)"success" else "border")))
        }
      }
    }
  }
  Column(verticalArrangement = Arrangement.spacedBy(tokens.gap)) {
    if (horizontal) {
      Row(Modifier.horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) { progress() }
    } else {
      Column { progress() }
    }
    eta?.let { Text(it) }
  }
}
