package dev.molecule
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import kotlin.math.roundToLong

enum class GpaScale(
  val maximum: Double,
) {
  Four(4.0),
  Five(5.0),
  Percentage(100.0),
}

enum class GradeColumn { Title, Letter, Numeric, Weight, Contribution, Posted }

data class Grade(
  val id: String,
  val title: String,
  val score: Double,
  val letter: String? = null,
  val maxPoints: Double? = null,
  val weight: Double? = null,
  val contribution: Double? = null,
  val postedAt: String? = null,
) {
  fun percentage(): Double {
    val max = maxPoints?.takeIf { it > 0 } ?: 100.0
    val result = (score / max) * 100
    return if (result.isFinite()) result.coerceIn(0.0, 100.0) else 0.0
  }

  fun numeric(scale: GpaScale): String {
    if (scale == GpaScale.Percentage) return formatGpa(percentage(), scale)
    val points = score.toString().removeSuffix(".0")
    return if (maxPoints != null && maxPoints > 0) points + " / " + maxPoints.toString().removeSuffix(".0") else points
  }
}

internal expect fun fixedGpa(value: Double): String

fun formatGpa(
  value: Double,
  scale: GpaScale,
): String {
  val number = if (value.isFinite() && value != 0.0) value else 0.0
  return if (scale == GpaScale.Percentage) number.roundToLong().toString() + "%" else fixedGpa(number)
}

@Composable
fun MoleculeGpaCard(
  gpa: Double,
  scale: GpaScale,
  max: Double? = null,
  trend: Trend? = null,
  trendLabel: ContentSlot? = null,
) {
  val ceiling = max?.takeIf { it > 0 } ?: scale.maximum
  val gap = LocalTokens.current.gap
  Card {
    Column(Modifier.padding(gap), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
      Text(t("gradebook.gpa.title", "GPA"), style = MaterialTheme.typography.titleMedium)
      Text(formatGpa(gpa, scale), style = MaterialTheme.typography.headlineLarge)
      Text(t("gradebook.gpa.outOf", "out of {{max}}", mapOf("max" to formatGpa(ceiling, scale))))
      if (trend != null) {
        val label =
          when (trend) {
            Trend.Up -> t("gradebook.gpa.trend.up", "Trending up")
            Trend.Down -> t("gradebook.gpa.trend.down", "Trending down")
            Trend.Flat -> t("gradebook.gpa.trend.flat", "Steady")
          }
        MoleculeStatusBadge(trend.arrow + " " + label, trend.tone)
        trendLabel?.invoke()
      }
    }
  }
}

@Composable
fun MoleculeGradebook(
  grades: List<Grade>,
  scale: GpaScale,
  onCellClick: ((Grade, GradeColumn) -> Unit)? = null,
) {
  if (grades.isEmpty()) {
    Text(t("gradebook.empty", "No grades yet."))
    return
  }
  val name = t("gradebook.aria.region", "Gradebook")
  val gap = LocalTokens.current.gap
  val headers =
    listOf(
      t("gradebook.col.title", "Course"),
      t("gradebook.col.letter", "Letter"),
      if (scale == GpaScale.Percentage) t("gradebook.col.numericPct", "Score (%)") else t("gradebook.col.numeric", "Score"),
      t("gradebook.col.weight", "Weight"),
      t("gradebook.col.contribution", "GPA contribution"),
      t("gradebook.col.posted", "Posted"),
    )
  val cell = Modifier.width(LocalTokens.current.width / 3).padding(gap / 2)
  Column(Modifier.fillMaxWidth().semantics { contentDescription = name }.horizontalScroll(rememberScrollState())) {
    Row { for (header in headers) Text(header, cell.semantics { heading() }, style = MaterialTheme.typography.labelLarge) }
    for (grade in grades) {
      key(grade.id) {
        Row {
          val values =
            listOf(
              grade.title,
              grade.letter,
              grade.numeric(scale),
              grade.weight?.let {
                formatGpa(it * 100, GpaScale.Percentage)
              },
              grade.contribution?.let { formatGpa(it, scale) },
              grade.postedAt,
            )
          values.forEachIndexed { index, value ->
            val action =
              if (onCellClick == null) {
                Modifier
              } else {
                Modifier.clickable(role = Role.Button) {
                  onCellClick(grade, GradeColumn.entries[index])
                }
              }
            Text(value ?: "—", action.then(cell))
          }
        }
      }
    }
  }
}
