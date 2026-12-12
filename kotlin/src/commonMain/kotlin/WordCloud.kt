package dev.molecule
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.sp
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin

data class CloudWord(
  val text: String,
  val value: Double,
  val color: Color? = null,
)

data class WordBounds(
  val x: Double,
  val y: Double,
  val width: Double,
  val height: Double,
) {
  fun overlaps(other: WordBounds) = x + width > other.x && other.x + other.width > x && y + height > other.y && other.y + other.height > y
}

data class PlacedWord(
  val word: CloudWord,
  val x: Double,
  val y: Double,
  val fontSize: Double,
  val rotation: Int,
) {
  val bounds: WordBounds get() {
    val width = word.text.length * fontSize * 0.55
    val w = (if (rotation == 90) fontSize else width) + 4
    val h = (if (rotation == 90) width else fontSize) + 4
    return WordBounds(x - w / 2, y - h / 2, w, h)
  }
}

data class CloudOptions(
  val width: Double = 400.0,
  val height: Double = 300.0,
  val minFont: Double = 12.0,
  val maxFont: Double = 64.0,
  val mixed: Boolean = false,
) {
  init {
    require(width.isFinite() && height.isFinite() && width > 0 && height > 0)
    require(minFont > 0 && maxFont >= minFont && maxFont.isFinite())
  }
}

fun packWords(
  words: List<CloudWord>,
  options: CloudOptions = CloudOptions(),
): List<PlacedWord> {
  if (words.isEmpty()) return emptyList()
  val sorted = words.sortedByDescending { it.value }
  val min = sorted.last().value
  val max = sorted.first().value
  val placed = mutableListOf<PlacedWord>()
  val occupied = mutableListOf<WordBounds>()
  sorted.forEachIndexed { index, word ->
    val ratio = if (max <= min) 0.5 else (word.value - min) / (max - min)
    val size = options.minFont + ratio * (options.maxFont - options.minFont)
    val rotation = if (options.mixed && index % 4 == 3) 90 else 0
    var angle = 0.0
    while (angle < PI * 80) {
      val radius = 1.2 * angle
      val point = PlacedWord(word, options.width / 2 + radius * cos(angle), options.height / 2 + radius * sin(angle), size, rotation)
      val box = point.bounds
      if (box.x >= 0 && box.y >= 0 && box.x + box.width <= options.width && box.y + box.height <= options.height &&
        occupied.none {
          it.overlaps(box)
        }
      ) {
        occupied.add(box)
        placed.add(point)
        break
      }
      angle += 0.1
    }
  }
  return placed
}

@Composable
fun MoleculeWordCloud(
  words: List<CloudWord>,
  options: CloudOptions = CloudOptions(),
  colorScale: List<Color> =
    listOf(MaterialTheme.colorScheme.primary, MaterialTheme.colorScheme.secondary, MaterialTheme.colorScheme.tertiary),
  onWordClick: ((CloudWord) -> Unit)? = null,
  ariaLabel: String = t("word-cloud.aria.cloud", "Word cloud"),
) {
  val packed = remember(words, options) { packWords(words, options) }
  if (packed.isEmpty()) {
    Text(t("word-cloud.aria.empty", "No words to display"))
    return
  }
  Layout(
    content = {
      packed.forEachIndexed { index, item ->
        val color = item.word.color ?: colorScale.getOrNull(index % colorScale.size.coerceAtLeast(1)) ?: MaterialTheme.colorScheme.primary
        val action = if (onWordClick == null) Modifier else Modifier.clickable(role = Role.Button) { onWordClick(item.word) }
        Text(
          item.word.text,
          Modifier.rotate(item.rotation.toFloat()).then(action),
          color = color,
          fontSize = item.fontSize.sp,
          lineHeight = item.fontSize.sp,
          maxLines = 1,
          softWrap = false,
        )
      }
    },
    modifier =
      Modifier.fillMaxWidth().aspectRatio((options.width / options.height).toFloat()).clipToBounds().semantics {
        contentDescription =
          ariaLabel
      },
  ) { measurables, constraints ->
    val children = measurables.map { it.measure(Constraints()) }
    val scale = constraints.maxWidth / options.width
    layout(constraints.maxWidth, constraints.maxHeight) {
      children.forEachIndexed { index, child ->
        val point = packed[index]
        val width = point.word.text.length * point.fontSize * 0.55 * scale
        val height = point.fontSize * scale
        val factor = minOf(width / child.width.coerceAtLeast(1), height / child.height.coerceAtLeast(1)).toFloat()
        child.placeWithLayer((point.x * scale - child.width / 2).roundToInt(), (point.y * scale - child.height / 2).roundToInt()) {
          scaleX = factor
          scaleY = factor
        }
      }
    }
  }
}
