package dev.molecule
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription

enum class StageStatus { Completed, Current, Upcoming }

fun stageStatus(
  index: Int,
  currentIndex: Int,
) = when {
  index < currentIndex -> StageStatus.Completed
  index == currentIndex -> StageStatus.Current
  else -> StageStatus.Upcoming
}

data class TimelineStage(
  val id: String,
  val label: String,
  val subtitle: String? = null,
  val onClick: (() -> Unit)? = null,
)

@Composable
private fun StageStatus.description() =
  when (this) {
    StageStatus.Completed -> t("stageTimeline.completed", "completed")
    StageStatus.Current -> t("stageTimeline.current", "current")
    StageStatus.Upcoming -> t("stageTimeline.upcoming", "upcoming")
  }

@Composable
private fun StageDot(status: StageStatus) {
  val colors = MaterialTheme.colorScheme
  Box(
    Modifier.size(LocalTokens.current.gap).background(
      when (status) {
        StageStatus.Upcoming -> colors.outlineVariant
        StageStatus.Current -> colors.primary
        StageStatus.Completed -> colors.secondary
      },
      CircleShape,
    ),
  )
}

@Composable
fun MoleculeStageTimeline(
  stages: List<TimelineStage>,
  currentIndex: Int,
) {
  val label = t("stageTimeline.group", "Stage timeline")
  val spacing = LocalTokens.current.gap
  Column(Modifier.semantics { contentDescription = label }, verticalArrangement = Arrangement.spacedBy(spacing)) {
    if (stages.isNotEmpty()) {
      LinearProgressIndicator(progress = { (currentIndex.toFloat() / (stages.size - 1).coerceAtLeast(1)).coerceIn(0f, 1f) })
      Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(spacing)) {
        stages.forEachIndexed { i, stage ->
          key(stage.id) {
            val status = stageStatus(i, currentIndex)
            val description =
              t(
                "stageTimeline.stage",
                "Stage {{index}} of {{total}}: {{label}} ({{status}})",
                mapOf(
                  "index" to (i + 1).toString(),
                  "total" to stages.size.toString(),
                  "label" to stage.label,
                  "status" to status.description(),
                ),
              )
            val action = stage.onClick?.let { Modifier.clickable(onClick = it) } ?: Modifier
            Column(
              action.semantics {
                contentDescription = description
                selected = status == StageStatus.Current
              },
              horizontalAlignment = Alignment.CenterHorizontally,
            ) {
              StageDot(status)
              Text(
                stage.label,
                style =
                  if (status ==
                    StageStatus.Current
                  ) {
                    MaterialTheme.typography.titleMedium
                  } else {
                    MaterialTheme.typography.bodyMedium
                  },
              )
              stage.subtitle?.let { Text(it, style = MaterialTheme.typography.labelSmall) }
            }
          }
        }
      }
    }
  }
}

data class StatusStep(
  val key: String,
  val label: String,
)

@Composable
fun MoleculeStatusTimeline(
  steps: List<StatusStep>,
  currentKey: String,
  label: String? = null,
) {
  val current = steps.indexOfFirst { it.key == currentKey }
  val spacing = LocalTokens.current.gap
  Column(Modifier.semantics { if (label != null) contentDescription = label }, verticalArrangement = Arrangement.spacedBy(spacing)) {
    steps.forEachIndexed { i, step ->
      key(step.key) {
        val status = stageStatus(i, current)
        val description = status.description()
        Row(
          Modifier.semantics(mergeDescendants = true) {
            selected = current == i
            stateDescription = description
          },
          horizontalArrangement = Arrangement.spacedBy(spacing),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          StageDot(status)
          Text(
            step.label,
            style =
              if (current ==
                i
              ) {
                MaterialTheme.typography.titleMedium
              } else {
                MaterialTheme.typography.bodyMedium
              },
            color =
              if (i <=
                current
              ) {
                MaterialTheme.colorScheme.onSurface
              } else {
                MaterialTheme.colorScheme.onSurfaceVariant
              },
          )
        }
      }
    }
  }
}

enum class ComponentHealth { Operational, Maintenance, Degraded, PartialOutage, MajorOutage }

data class MonitoredService(
  val id: String,
  val name: String,
  val status: ComponentHealth,
  val subtitle: String? = null,
)

data class ServiceGroup(
  val id: String,
  val name: String,
  val services: List<MonitoredService>,
)

fun overallHealth(groups: List<ServiceGroup>) =
  groups.maxOfOrNull { group -> group.services.maxOfOrNull { it.status } ?: ComponentHealth.Operational } ?: ComponentHealth.Operational

@Composable
private fun HealthLabel(health: ComponentHealth) {
  val colors = MaterialTheme.colorScheme
  val (label, color) =
    when (health) {
      ComponentHealth.Operational -> t("status.operational", "Operational") to colors.primary
      ComponentHealth.Maintenance -> t("status.maintenance", "Under maintenance") to colors.secondary
      ComponentHealth.Degraded -> t("status.degraded", "Degraded performance") to colors.tertiary
      ComponentHealth.PartialOutage -> t("status.partial-outage", "Partial outage") to colors.error
      ComponentHealth.MajorOutage -> t("status.major-outage", "Major outage") to colors.error
    }
  Text(label, color = color, style = MaterialTheme.typography.labelLarge)
}

@Composable
fun MoleculeStatusSummary(
  groups: List<ServiceGroup>,
  overall: ComponentHealth? = null,
  header: @Composable (() -> Unit)? = null,
  footer: @Composable (() -> Unit)? = null,
) {
  Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    header?.invoke()
    HealthLabel(overall ?: overallHealth(groups))
    groups.forEach { group ->
      key(group.id) {
        MoleculeCard {
          Text(group.name, style = MaterialTheme.typography.titleMedium)
          group.services.forEach { service ->
            key(service.id) {
              Row(horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
                Column(Modifier.weight(1f)) {
                  Text(service.name)
                  service.subtitle?.let { Text(it, style = MaterialTheme.typography.labelSmall) }
                }
                HealthLabel(service.status)
              }
            }
          }
        }
      }
    }
    footer?.invoke()
  }
}
