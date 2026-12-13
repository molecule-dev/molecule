package dev.molecule

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import kotlin.math.abs
import kotlin.math.roundToLong

@Composable
private fun CardHeading(title: String) {
  Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
}

data class EmptyView(
  val title: String,
  val description: String? = null,
  val action: (@Composable () -> Unit)? = null,
)

@Composable
fun MoleculeEmptyState(
  view: EmptyView,
  icon: (@Composable () -> Unit)? = null,
) {
  val gap = LocalTokens.current.gap
  Column(
    Modifier.fillMaxWidth().padding(gap),
    verticalArrangement = Arrangement.spacedBy(gap),
    horizontalAlignment = Alignment.CenterHorizontally,
  ) {
    icon?.invoke()
    CardHeading(view.title)
    view.description?.let { Text(it) }
    view.action?.invoke()
  }
}

@Composable
fun MoleculeEmptyState(
  title: String,
  description: String? = null,
  icon: (@Composable () -> Unit)? = null,
  action: (@Composable () -> Unit)? = null,
) {
  MoleculeEmptyState(EmptyView(title, description, action), icon)
}

@Composable
fun MoleculeCtaCard(
  title: String,
  description: String? = null,
  eyebrow: String? = null,
  horizontal: Boolean = false,
  media: (@Composable () -> Unit)? = null,
  action: (@Composable () -> Unit)? = null,
) {
  val gap = LocalTokens.current.gap
  val body: @Composable () -> Unit = {
    Column(verticalArrangement = Arrangement.spacedBy(gap)) {
      eyebrow?.let { Text(it, style = MaterialTheme.typography.labelLarge) }
      CardHeading(title)
      description?.let { Text(it) }
      action?.invoke()
    }
  }
  MoleculeCard {
    if (horizontal) {
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.weight(1f)) { body() }
        media?.invoke()
      }
    } else {
      media?.invoke()
      body()
    }
  }
}

data class AchievementProgress(
  val value: Double,
  val max: Double,
) {
  init {
    require(value.isFinite() && max.isFinite() && max > 0)
  }

  val fraction get() = (value / max).coerceIn(0.0, 1.0).toFloat()
}

@Composable
fun MoleculeAchievementCard(
  name: String,
  description: String? = null,
  earned: Boolean = false,
  earnedAt: String? = null,
  tier: String? = null,
  progress: AchievementProgress? = null,
  earnedLabel: String? = null,
  lockedLabel: String? = null,
  icon: @Composable () -> Unit,
) {
  val unlocked = earnedLabel ?: t("achievementCard.earned", "Earned")
  val locked = lockedLabel ?: t("achievementCard.locked", "Locked")
  val state = if (earned)unlocked else locked
  MoleculeCard {
    Row(
      Modifier.fillMaxWidth().semantics { stateDescription = state },
      horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
    ) {
      icon()
      Column(Modifier.weight(1f)) {
        CardHeading(name)
        description?.let { Text(it) }
        when {
          earned -> Text(listOfNotNull(unlocked, earnedAt).joinToString(" "))
          progress != null -> LinearProgressIndicator(progress = { progress.fraction }, modifier = Modifier.fillMaxWidth())
          else -> Text(locked, style = MaterialTheme.typography.labelMedium)
        }
      }
      tier?.let { Text(it, style = MaterialTheme.typography.labelLarge) }
    }
  }
}

data class Address(
  val line1: String? = null,
  val line2: String? = null,
  val city: String? = null,
  val state: String? = null,
  val postalCode: String? = null,
  val country: String? = null,
) {
  fun lines(): List<String> {
    val cityState = listOfNotNull(city, state).filter { it.isNotBlank() }.joinToString(", ")
    val locality = listOfNotNull(cityState, postalCode).filter { it.isNotBlank() }.joinToString(" ")
    return listOfNotNull(line1, line2, locality, country).filter { it.isNotBlank() }
  }
}

@Composable
fun MoleculeAddressDisplay(
  address: Address,
  name: String? = null,
  phone: String? = null,
  inline: Boolean = false,
  leading: (@Composable () -> Unit)? = null,
  actions: (@Composable () -> Unit)? = null,
  onDial: ((String) -> Unit)? = null,
) {
  val uri = LocalUriHandler.current
  Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    leading?.invoke()
    Column(Modifier.weight(1f)) {
      name?.let { CardHeading(it) }
      if (inline) Text(address.lines().joinToString(", ")) else address.lines().forEach { Text(it) }
      if (!phone.isNullOrBlank()) {
        TextButton({
          if (onDial ==
            null
          ) {
            uri.openUri("tel:" + phone.filter { it.isDigit() || it in "+*#," })
          } else {
            onDial(phone)
          }
        }) { Text(phone) }
      }
    }
    actions?.invoke()
  }
}

data class AuditLogEntry(
  val id: String,
  val actor: String,
  val action: String,
  val timestamp: String,
  val target: String? = null,
  val oldValue: String? = null,
  val newValue: String? = null,
  val environment: String? = null,
  val traceId: String? = null,
)

@Composable
fun MoleculeAuditLogRow(
  entry: AuditLogEntry,
  onClick: (() -> Unit)? = null,
) {
  val click = if (onClick == null)Modifier else Modifier.clickable(onClick = onClick)
  Column(Modifier.fillMaxWidth().then(click).padding(LocalTokens.current.gap)) {
    Text(listOfNotNull(entry.actor, entry.action, entry.target).joinToString(" "), style = MaterialTheme.typography.titleMedium)
    Text(listOfNotNull(entry.timestamp, entry.environment).joinToString(" · "), style = MaterialTheme.typography.labelMedium)
    val values = listOfNotNull(entry.oldValue, entry.newValue)
    if (values.isNotEmpty()) Text(values.joinToString(" → "))
    entry.traceId?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
  }
}

fun formatDeltaPercent(delta: Double): String {
  require(delta.isFinite())
  val arrow =
    when {
      delta > 0 -> "▲"
      delta < 0 -> "▼"
      else -> "–"
    }
  val tenths = (abs(delta) * 10).roundToLong()
  val number = if (tenths == Long.MAX_VALUE)abs(delta).toString() else "${tenths / 10}.${tenths % 10}"
  return "$arrow $number%"
}

@Composable
fun MoleculeComparisonRow(
  label: String,
  current: String,
  previous: String? = null,
  deltaPct: Double? = null,
  periodLabel: String? = null,
  formatDelta: (Double) -> String = ::formatDeltaPercent,
) {
  Row(
    Modifier.fillMaxWidth(),
    horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Column(Modifier.weight(1f)) {
      Text(label, style = MaterialTheme.typography.titleMedium)
      periodLabel?.let { Text(it, style = MaterialTheme.typography.labelMedium) }
    }
    Text(current)
    previous?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
    if (deltaPct != null && deltaPct.isFinite()) {
      val color =
        when {
          deltaPct > 0 -> LocalTokens.current.color("success")
          deltaPct < 0 -> MaterialTheme.colorScheme.error
          else -> MaterialTheme.colorScheme.secondary
        }
      Text(formatDelta(deltaPct), color = color)
    }
  }
}
