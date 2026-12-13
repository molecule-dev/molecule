package dev.molecule
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics

enum class MuscleGroup(
  val label: String,
  val accent: Color,
) {
  Chest("Chest", Color(0xffef4444)),
  Back("Back", Color(0xff3b82f6)),
  Shoulders("Shoulders", Color(0xff8b5cf6)),
  Biceps("Biceps", Color(0xffec4899)),
  Triceps("Triceps", Color(0xfff97316)),
  Forearms("Forearms", Color(0xfff59e0b)),
  Core("Core", Color(0xff10b981)),
  Glutes("Glutes", Color(0xffa855f7)),
  Quads("Quads", Color(0xff14b8a6)),
  Hamstrings("Hamstrings", Color(0xff06b6d4)),
  Calves("Calves", Color(0xff84cc16)),
  FullBody("Full body", Color(0xff6366f1)),
}

enum class MuscleSize(
  val scale: Float,
) {
  Small(2f),
  Medium(3f),
  Large(4.5f),
}

@Composable
fun MoleculeMuscleGroupBadge(
  group: MuscleGroup,
  label: String? = null,
  compact: Boolean = false,
  size: MuscleSize = MuscleSize.Medium,
  accent: Color = group.accent,
) {
  val name = label ?: t("muscleGroupBadge.group." + group.name.replaceFirstChar { it.lowercase() }, group.label)
  val description = t("muscleGroupBadge.group", "{{name}} muscle group", mapOf("name" to name))
  val gap = LocalTokens.current.gap
  val pad = if (compact) gap / 4 else gap / 2
  val muted = MaterialTheme.colorScheme.outline
  Surface(
    Modifier.semantics {
      contentDescription = description
    },
    shape = CircleShape,
    color = MaterialTheme.colorScheme.surfaceVariant,
    border =
      BorderStroke(
        androidx.compose.ui.unit.Dp.Hairline,
        accent,
      ),
  ) {
    Row(
      Modifier.padding(horizontal = pad * 2, vertical = pad),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(pad),
    ) {
      Canvas(Modifier.size(gap * size.scale)) {
        val u = this.size.minDimension / 32

        fun tint(vararg groups: MuscleGroup) = if (group == MuscleGroup.FullBody || group in groups) accent else muted

        fun part(
          x: Int,
          y: Int,
          endX: Int,
          endY: Int,
          width: Float,
          vararg groups: MuscleGroup,
        ) {
          drawLine(tint(*groups), Offset(x * u, y * u), Offset(endX * u, endY * u), width * u, StrokeCap.Round)
        }
        drawCircle(tint(), 2.4f * u, Offset(16 * u, 3 * u))
        part(16, 8, 16, 10, 7f, MuscleGroup.Chest, MuscleGroup.Back)
        part(16, 12, 16, 15, 5.5f, MuscleGroup.Core)
        for (side in listOf(-1, 1)) {
          fun x(n: Int) = 16 + n * side
          part(x(4), 7, x(5), 8, 3f, MuscleGroup.Shoulders)
          part(x(5), 9, x(6), 12, 2.4f, MuscleGroup.Biceps, MuscleGroup.Triceps)
          part(x(6), 13, x(7), 17, 2f, MuscleGroup.Forearms)
          part(x(1), 17, x(2), 18, 4f, MuscleGroup.Glutes)
          part(x(2), 20, x(2), 24, 3.4f, MuscleGroup.Quads, MuscleGroup.Hamstrings)
          part(x(2), 26, x(2), 30, 2.4f, MuscleGroup.Calves)
        }
      }
      Text(name, style = if (compact) MaterialTheme.typography.labelSmall else MaterialTheme.typography.labelLarge)
    }
  }
}
