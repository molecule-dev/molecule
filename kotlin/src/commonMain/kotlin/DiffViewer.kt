package dev.molecule
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily

enum class ChangeKind(
  val symbol: String,
) {
  Added("+"),
  Removed("-"),
  Context(" "),
}

data class DiffLine(
  val kind: ChangeKind,
  val text: String,
)

/** Keep one row of LCS lengths and one decision bit per cell. Ties prefer removals. */
fun diffLines(
  before: String,
  after: String,
): List<DiffLine> {
  val left = before.split('\n')
  val right = after.split('\n')
  val row = IntArray(right.size + 1)
  val insert = Array(left.size) { IntArray((right.size + 31) / 32) }
  for (i in left.indices.reversed()) {
    var diagonal = 0
    for (j in right.indices.reversed()) {
      val below = row[j]
      if (left[i] == right[j]) {
        row[j] = diagonal + 1
      } else if (below < row[j + 1]) {
        row[j] = row[j + 1]
        insert[i][j / 32] = insert[i][j / 32] or (1 shl (j % 32))
      }
      diagonal = below
    }
  }
  return buildList {
    var i = 0
    var j = 0
    while (i < left.size || j < right.size) {
      when {
        i == left.size -> add(DiffLine(ChangeKind.Added, right[j++]))
        j == right.size -> add(DiffLine(ChangeKind.Removed, left[i++]))
        left[i] == right[j] -> {
          add(DiffLine(ChangeKind.Context, left[i++]))
          j++
        }
        insert[i][j / 32] and (1 shl (j % 32)) != 0 -> add(DiffLine(ChangeKind.Added, right[j++]))
        else -> add(DiffLine(ChangeKind.Removed, left[i++]))
      }
    }
  }
}

@Composable
private fun DiffColumn(
  lines: List<DiffLine>,
  numbers: Boolean,
  modifier: Modifier,
) {
  val tokens = LocalTokens.current
  val style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace)
  Column(modifier.horizontalScroll(rememberScrollState())) {
    lines.forEachIndexed { index, line ->
      val background =
        when (line.kind) {
          ChangeKind.Added -> tokens.color("successLight")
          ChangeKind.Removed -> tokens.color("errorLight")
          ChangeKind.Context -> MaterialTheme.colorScheme.surface
        }
      Surface(color = background) {
        Row(horizontalArrangement = Arrangement.spacedBy(tokens.gap / 2)) {
          if (numbers) Text((index + 1).toString(), Modifier.width(tokens.control), style = style)
          Text(line.kind.symbol, style = style)
          Text(line.text, style = style, softWrap = false)
        }
      }
    }
  }
}

@Composable
fun MoleculeDiffViewer(
  before: String,
  after: String,
  split: Boolean = false,
  showLineNumbers: Boolean = true,
  filename: String? = null,
) {
  val lines = remember(before, after) { diffLines(before, after) }
  Column {
    if (filename !=
      null
    ) {
      Text(filename, Modifier.padding(LocalTokens.current.gap / 2).semantics { heading() }, style = MaterialTheme.typography.labelLarge)
    }
    SelectionContainer {
      if (split) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
          DiffColumn(lines.filter { it.kind != ChangeKind.Added }, showLineNumbers, Modifier.weight(1f))
          DiffColumn(lines.filter { it.kind != ChangeKind.Removed }, showLineNumbers, Modifier.weight(1f))
        }
      } else {
        DiffColumn(lines, showLineNumbers, Modifier.fillMaxWidth())
      }
    }
  }
}
