package dev.molecule

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

// ---------------------------------------------------------------------------
// 18. Spreadsheet Grid Feature (spreadsheet-grid-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

fun spreadsheetColumnLetter(col: Int): String {
  require(col >= 0) { "Column index must be non-negative: $col" }
  var n = col
  val chars = mutableListOf<Char>()
  while (n >= 0) {
    chars.add(('A'.code + (n % 26)).toChar())
    n = (n / 26) - 1
  }
  return chars.reversed().joinToString("")
}

fun spreadsheetColumnIndex(letters: String): Int {
  val trimmed = letters.trim().uppercase()
  if (trimmed.isEmpty() || trimmed.any { it !in 'A'..'Z' }) return -1
  var result = 0
  for (ch in trimmed) {
    result = result * 26 + (ch.code - 'A'.code + 1)
  }
  return result - 1
}

fun spreadsheetCellRef(
  row: Int,
  col: Int,
): String {
  require(row >= 0 && col >= 0) { "Row and column must be non-negative" }
  return "${spreadsheetColumnLetter(col)}${row + 1}"
}

fun parseSpreadsheetCellRef(ref: String): Pair<Int, Int>? {
  val trimmed = ref.trim().uppercase()
  if (trimmed.isEmpty()) return null
  var split = 0
  while (split < trimmed.length && trimmed[split] in 'A'..'Z') split++
  if (split == 0 || split == trimmed.length) return null
  val col = spreadsheetColumnIndex(trimmed.substring(0, split))
  val rowNum = trimmed.substring(split).toIntOrNull() ?: return null
  if (col < 0 || rowNum <= 0) return null
  return (rowNum - 1) to col
}

data class SpreadsheetSelection(
  val r1: Int,
  val c1: Int,
  val r2: Int = r1,
  val c2: Int = c1,
) {
  fun normalized(): SpreadsheetSelection =
    SpreadsheetSelection(
      r1 = min(r1, r2),
      c1 = min(c1, c2),
      r2 = max(r1, r2),
      c2 = max(c1, c2),
    )

  fun contains(
    row: Int,
    col: Int,
  ): Boolean {
    val n = normalized()
    return row in n.r1..n.r2 && col in n.c1..n.c2
  }
}

fun parseClipboardTsv(text: String): List<List<String>> {
  val lines = text.replace("\r\n", "\n").split('\n').toMutableList()
  while (lines.isNotEmpty() && lines.last().isEmpty()) {
    lines.removeAt(lines.lastIndex)
  }
  return lines.map { it.split('\t') }
}

fun serializeSelectionTsv(
  values: Map<String, String>,
  selection: SpreadsheetSelection,
): String {
  val n = selection.normalized()
  return (n.r1..n.r2).joinToString("\n") { row ->
    (n.c1..n.c2).joinToString("\t") { col ->
      values[spreadsheetCellRef(row, col)].orEmpty()
    }
  }
}

fun computeSpreadsheetVisibleRange(
  scrollPx: Int,
  viewportPx: Int,
  itemSizePx: Int,
  total: Int,
  overscan: Int = 2,
): IntRange {
  if (total <= 0 || itemSizePx <= 0) return IntRange.EMPTY
  val start = max(0, floor(scrollPx.toDouble() / itemSizePx).toInt() - overscan)
  val end = min(total - 1, ceil((scrollPx + viewportPx).toDouble() / itemSizePx).toInt() - 1 + overscan)
  return start..end
}

private class FormulaEvaluationError(
  val code: String,
) : Exception(code)

private fun formatFormulaNumber(value: Double): String {
  if (!value.isFinite()) return "#ERROR!"
  val longVal = value.toLong()
  if (value == longVal.toDouble()) return longVal.toString()
  return value.toString()
}

class SpreadsheetModel(
  val rows: Int,
  val columns: Int,
  initialCells: Map<String, String> = emptyMap(),
) {
  init {
    require(rows > 0 && columns > 0) { "Spreadsheet dimensions must be positive" }
  }

  var cells by mutableStateOf(initialCells.mapKeys { it.key.trim().uppercase() })
    private set

  var filterColumn by mutableStateOf<Int?>(null)
    private set

  var filterQuery by mutableStateOf("")
    private set

  private val undoStack = mutableListOf<Map<String, String>>()
  private val redoStack = mutableListOf<Map<String, String>>()

  val canUndo: Boolean get() = undoStack.isNotEmpty()
  val canRedo: Boolean get() = redoStack.isNotEmpty()

  private fun commitSnapshot(next: Map<String, String>) {
    if (next == cells) return
    undoStack.add(cells)
    redoStack.clear()
    cells = next
  }

  fun getRaw(ref: String): String = cells[ref.trim().uppercase()].orEmpty()

  fun getRaw(
    row: Int,
    col: Int,
  ): String = getRaw(spreadsheetCellRef(row, col))

  fun setCell(
    ref: String,
    raw: String,
  ) {
    val key = ref.trim().uppercase()
    val next = if (raw.isEmpty()) cells - key else cells + (key to raw)
    commitSnapshot(next)
  }

  fun setCell(
    row: Int,
    col: Int,
    raw: String,
  ) {
    if (row !in 0 until rows || col !in 0 until columns) return
    setCell(spreadsheetCellRef(row, col), raw)
  }

  fun clearCell(ref: String) {
    setCell(ref, "")
  }

  fun undo(): Boolean {
    if (undoStack.isEmpty()) return false
    redoStack.add(cells)
    cells = undoStack.removeAt(undoStack.lastIndex)
    return true
  }

  fun redo(): Boolean {
    if (redoStack.isEmpty()) return false
    undoStack.add(cells)
    cells = redoStack.removeAt(redoStack.lastIndex)
    return true
  }

  fun evaluate(
    row: Int,
    col: Int,
  ): String = evaluate(spreadsheetCellRef(row, col))

  fun evaluate(ref: String): String = evaluateInternal(ref.trim().uppercase(), emptySet())

  private fun evaluateInternal(
    ref: String,
    visiting: Set<String>,
  ): String {
    if (ref in visiting) throw FormulaEvaluationError("#CYCLE!")
    val raw = cells[ref].orEmpty()
    if (!raw.startsWith("=")) return raw
    return try {
      val parser = FormulaParser(raw.drop(1), visiting + ref)
      val value = parser.parseAll()
      formatFormulaNumber(value)
    } catch (err: FormulaEvaluationError) {
      err.code
    }
  }

  private fun evaluateNumericCell(
    ref: String,
    visiting: Set<String>,
    strict: Boolean = true,
  ): Double? {
    val result = evaluateInternal(ref, visiting)
    if (result.startsWith("#")) throw FormulaEvaluationError(result)
    if (result.isBlank()) return null
    val parsed = result.trim().toDoubleOrNull()
    if (parsed == null && strict) throw FormulaEvaluationError("#VALUE!")
    return parsed
  }

  private inner class FormulaParser(
    private val expr: String,
    private val visiting: Set<String>,
  ) {
    private var pos = 0

    private fun skipSpaces() {
      while (pos < expr.length && expr[pos].isWhitespace()) pos++
    }

    private fun peek(): Char? {
      skipSpaces()
      return if (pos < expr.length) expr[pos] else null
    }

    fun parseAll(): Double {
      val result = parseExpression()
      skipSpaces()
      if (pos < expr.length) throw FormulaEvaluationError("#ERROR!")
      return result
    }

    private fun parseExpression(): Double {
      var left = parseTerm()
      while (true) {
        when (peek()) {
          '+' -> {
            pos++
            left += parseTerm()
          }
          '-' -> {
            pos++
            left -= parseTerm()
          }
          else -> return left
        }
      }
    }

    private fun parseTerm(): Double {
      var left = parseUnary()
      while (true) {
        when (peek()) {
          '*' -> {
            pos++
            left *= parseUnary()
          }
          '/' -> {
            pos++
            val right = parseUnary()
            if (right == 0.0) throw FormulaEvaluationError("#DIV/0!")
            left /= right
          }
          else -> return left
        }
      }
    }

    private fun parseUnary(): Double =
      when (peek()) {
        '+' -> {
          pos++
          parseUnary()
        }
        '-' -> {
          pos++
          -parseUnary()
        }
        else -> parsePrimary()
      }

    private fun parsePrimary(): Double {
      val ch = peek() ?: throw FormulaEvaluationError("#ERROR!")
      if (ch == '(') {
        pos++
        val inside = parseExpression()
        if (peek() != ')') throw FormulaEvaluationError("#ERROR!")
        pos++
        return inside
      }
      if (ch.isDigit() || ch == '.') {
        return parseNumberLiteral()
      }
      if (ch.isLetter()) {
        return parseIdentifierOrCall()
      }
      throw FormulaEvaluationError("#ERROR!")
    }

    private fun parseNumberLiteral(): Double {
      skipSpaces()
      val start = pos
      var seenDot = false
      while (pos < expr.length && (expr[pos].isDigit() || (expr[pos] == '.' && !seenDot))) {
        if (expr[pos] == '.') seenDot = true
        pos++
      }
      return expr.substring(start, pos).toDoubleOrNull() ?: throw FormulaEvaluationError("#ERROR!")
    }

    private fun parseIdentifierOrCall(): Double {
      skipSpaces()
      val start = pos
      while (pos < expr.length && (expr[pos].isLetterOrDigit() || expr[pos] == '_')) pos++
      val ident = expr.substring(start, pos).uppercase()
      if (peek() == '(') {
        pos++
        val values = parseFunctionArgs()
        return applyFunction(ident, values)
      }
      if (parseSpreadsheetCellRef(ident) != null) {
        return evaluateNumericCell(ident, visiting) ?: 0.0
      }
      throw FormulaEvaluationError("#NAME?")
    }

    private fun parseFunctionArgs(): List<Double> {
      val values = mutableListOf<Double>()
      if (peek() == ')') {
        pos++
        return values
      }
      while (true) {
        skipSpaces()
        val savedPos = pos
        val range = tryParseCellRange()
        if (range != null) {
          values.addAll(expandRangeValues(range.first, range.second))
        } else {
          pos = savedPos
          values.add(parseExpression())
        }
        when (peek()) {
          ',' -> pos++
          ')' -> {
            pos++
            return values
          }
          else -> throw FormulaEvaluationError("#ERROR!")
        }
      }
    }

    private fun tryParseCellRange(): Pair<String, String>? {
      skipSpaces()
      val s1 = pos
      while (pos < expr.length && expr[pos].isLetterOrDigit()) pos++
      val first = expr.substring(s1, pos).uppercase()
      if (parseSpreadsheetCellRef(first) == null) return null
      skipSpaces()
      if (pos >= expr.length || expr[pos] != ':') return null
      pos++
      skipSpaces()
      val s2 = pos
      while (pos < expr.length && expr[pos].isLetterOrDigit()) pos++
      val second = expr.substring(s2, pos).uppercase()
      if (parseSpreadsheetCellRef(second) == null) return null
      return first to second
    }

    private fun expandRangeValues(
      startRef: String,
      endRef: String,
    ): List<Double> {
      val p1 = parseSpreadsheetCellRef(startRef) ?: throw FormulaEvaluationError("#ERROR!")
      val p2 = parseSpreadsheetCellRef(endRef) ?: throw FormulaEvaluationError("#ERROR!")
      val rMin = min(p1.first, p2.first)
      val rMax = max(p1.first, p2.first)
      val cMin = min(p1.second, p2.second)
      val cMax = max(p1.second, p2.second)
      val out = mutableListOf<Double>()
      for (r in rMin..rMax) {
        for (c in cMin..cMax) {
          val ref = spreadsheetCellRef(r, c)
          val numeric = evaluateNumericCell(ref, visiting, strict = false)
          if (numeric != null) out.add(numeric)
        }
      }
      return out
    }

    private fun applyFunction(
      name: String,
      values: List<Double>,
    ): Double =
      when (name) {
        "SUM" -> values.sum()
        "AVG", "AVERAGE" -> if (values.isEmpty()) 0.0 else values.sum() / values.size
        "MIN" -> values.minOrNull() ?: 0.0
        "MAX" -> values.maxOrNull() ?: 0.0
        "COUNT" -> values.size.toDouble()
        else -> throw FormulaEvaluationError("#NAME?")
      }
  }

  fun sortByColumn(
    col: Int,
    ascending: Boolean = true,
    headerRow: Boolean = false,
  ) {
    if (col !in 0 until columns) return
    val startRow = if (headerRow) 1 else 0
    if (startRow >= rows) return

    val rowData =
      (startRow until rows).map { row ->
        val rawRow = (0 until columns).associateWith { c -> getRaw(row, c) }
        val sortKey = evaluate(row, col)
        row to (rawRow to sortKey)
      }

    val comparator =
      Comparator<Pair<Int, Pair<Map<Int, String>, String>>> { a, b ->
        val va = a.second.second
        val vb = b.second.second
        val aBlank = va.isBlank()
        val bBlank = vb.isBlank()
        when {
          aBlank && bBlank -> 0
          aBlank -> 1
          bBlank -> -1
          else -> {
            val na = va.toDoubleOrNull()
            val nb = vb.toDoubleOrNull()
            val cmp =
              if (na != null && nb != null) {
                na.compareTo(nb)
              } else {
                va.lowercase().compareTo(vb.lowercase())
              }
            if (ascending) cmp else -cmp
          }
        }
      }

    val sorted = rowData.sortedWith(comparator)
    val next = mutableMapOf<String, String>()
    if (headerRow) {
      for (c in 0 until columns) {
        val raw = getRaw(0, c)
        if (raw.isNotEmpty()) next[spreadsheetCellRef(0, c)] = raw
      }
    }
    sorted.forEachIndexed { idx, (_, pair) ->
      val targetRow = startRow + idx
      pair.first.forEach { (c, raw) ->
        if (raw.isNotEmpty()) next[spreadsheetCellRef(targetRow, c)] = raw
      }
    }
    commitSnapshot(next)
  }

  fun setRowFilter(
    column: Int?,
    query: String,
  ) {
    filterColumn = column
    filterQuery = query
  }

  fun clearRowFilter() {
    filterColumn = null
    filterQuery = ""
  }

  fun visibleRowIndices(includeHeaderRow: Boolean = false): List<Int> {
    val q = filterQuery.trim().lowercase()
    if (q.isEmpty()) return (0 until rows).toList()
    val targetCol = filterColumn
    return (0 until rows).filter { row ->
      if (includeHeaderRow && row == 0) {
        true
      } else if (targetCol != null) {
        evaluate(row, targetCol).lowercase().contains(q)
      } else {
        (0 until columns).any { c -> evaluate(row, c).lowercase().contains(q) }
      }
    }
  }

  fun copySelectionTsv(
    selection: SpreadsheetSelection,
    includeEvaluated: Boolean = true,
  ): String {
    val n = selection.normalized()
    return (n.r1..n.r2).joinToString("\n") { row ->
      (n.c1..n.c2).joinToString("\t") { col ->
        if (includeEvaluated) evaluate(row, col) else getRaw(row, col)
      }
    }
  }

  fun pasteTsv(
    topRow: Int,
    topCol: Int,
    tsv: String,
  ) {
    val parsed = parseClipboardTsv(tsv)
    if (parsed.isEmpty()) return
    val next = cells.toMutableMap()
    parsed.forEachIndexed { rOffset, rowValues ->
      val r = topRow + rOffset
      if (r in 0 until rows) {
        rowValues.forEachIndexed { cOffset, cellText ->
          val c = topCol + cOffset
          if (c in 0 until columns) {
            val ref = spreadsheetCellRef(r, c)
            if (cellText.isEmpty()) next.remove(ref) else next[ref] = cellText
          }
        }
      }
    }
    commitSnapshot(next)
  }

  fun exportCsv(includeEvaluated: Boolean = true): String =
    (0 until rows).joinToString("\n") { row ->
      (0 until columns).joinToString(",") { col ->
        val value = if (includeEvaluated) evaluate(row, col) else getRaw(row, col)
        escapeCsvCell(value)
      }
    }
}

private fun escapeCsvCell(value: String): String {
  val needsQuotes = value.any { it == ',' || it == '"' || it == '\n' || it == '\r' }
  if (!needsQuotes) return value
  return "\"${value.replace("\"", "\"\"")}\""
}

@Composable
fun MoleculeSpreadsheetGrid(
  model: SpreadsheetModel,
  onExportCsv: ((String) -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  var selection by remember { mutableStateOf(SpreadsheetSelection(0, 0, 0, 0)) }
  val selectedRef = spreadsheetCellRef(selection.r1, selection.c1)
  var formulaDraft by remember(selectedRef, model.cells) { mutableStateOf(model.getRaw(selectedRef)) }
  val visibleRows = model.visibleRowIndices()

  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
    Row(
      Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
      horizontalArrangement = Arrangement.spacedBy(gap / 2),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      OutlinedButton(onClick = { model.undo() }, enabled = model.canUndo) {
        Text(t("spreadsheet.undo", "Undo"))
      }
      OutlinedButton(onClick = { model.redo() }, enabled = model.canRedo) {
        Text(t("spreadsheet.redo", "Redo"))
      }
      OutlinedButton(onClick = { model.sortByColumn(selection.c1, ascending = true) }) {
        Text(t("spreadsheet.sortAsc", "Sort A–Z"))
      }
      OutlinedButton(onClick = { model.sortByColumn(selection.c1, ascending = false) }) {
        Text(t("spreadsheet.sortDesc", "Sort Z–A"))
      }
      if (onExportCsv != null) {
        OutlinedButton(onClick = { onExportCsv(model.exportCsv(includeEvaluated = true)) }) {
          Text(t("spreadsheet.exportCsv", "Export CSV"))
        }
      }
    }

    Row(
      Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(gap / 2),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      MoleculeStatusBadge(selectedRef, Tone.Primary)
      OutlinedTextField(
        value = formulaDraft,
        onValueChange = { formulaDraft = it },
        modifier = Modifier.weight(1f),
        singleLine = true,
        label = { Text(t("spreadsheet.formulaBar", "Formula / value")) },
      )
      Button(onClick = { model.setCell(selectedRef, formulaDraft) }) {
        Text(t("spreadsheet.apply", "Apply"))
      }
    }

    val filterHint = t("spreadsheet.filterPlaceholder", "Filter rows…")
    OutlinedTextField(
      value = model.filterQuery,
      onValueChange = { model.setRowFilter(null, it) },
      modifier = Modifier.fillMaxWidth().semantics { contentDescription = filterHint },
      singleLine = true,
      placeholder = { Text(filterHint) },
    )

    Column(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
      Row {
        Box(
          Modifier
            .width(44.dp)
            .height(28.dp)
            .background(MaterialTheme.colorScheme.surfaceVariant)
            .border(1.dp, MaterialTheme.colorScheme.outlineVariant),
        )
        for (col in 0 until model.columns) {
          val letter = spreadsheetColumnLetter(col)
          Box(
            Modifier
              .width(88.dp)
              .height(28.dp)
              .background(MaterialTheme.colorScheme.surfaceVariant)
              .border(1.dp, MaterialTheme.colorScheme.outlineVariant),
            contentAlignment = Alignment.Center,
          ) {
            Text(letter, style = MaterialTheme.typography.labelMedium)
          }
        }
      }

      for (row in visibleRows) {
        Row {
          Box(
            Modifier
              .width(44.dp)
              .height(30.dp)
              .background(MaterialTheme.colorScheme.surfaceVariant)
              .border(1.dp, MaterialTheme.colorScheme.outlineVariant),
            contentAlignment = Alignment.Center,
          ) {
            Text((row + 1).toString(), style = MaterialTheme.typography.labelSmall)
          }
          for (col in 0 until model.columns) {
            val ref = spreadsheetCellRef(row, col)
            val isSelected = selection.contains(row, col)
            val display = model.evaluate(row, col)
            Box(
              Modifier
                .width(88.dp)
                .height(30.dp)
                .background(
                  if (isSelected) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surface,
                ).border(
                  if (isSelected) 2.dp else 1.dp,
                  if (isSelected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant,
                ).semantics {
                  contentDescription = "Cell $ref"
                  selected = isSelected
                }.clickable(role = Role.Button) {
                  selection = SpreadsheetSelection(row, col, row, col)
                  formulaDraft = model.getRaw(ref)
                }.padding(horizontal = 4.dp),
              contentAlignment = Alignment.CenterStart,
            ) {
              Text(display, style = MaterialTheme.typography.bodySmall, maxLines = 1)
            }
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 19. Stepper Feature (stepper-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

enum class StepperVisualVariant {
  Dots,
  Bar,
  Cards,
}

enum class StepperStepStatus {
  Completed,
  Current,
  Pending,
  Error,
}

data class StepperFeatureStep(
  val id: String,
  val label: String,
  val description: String? = null,
  val optional: Boolean = false,
  val error: String? = null,
  val completed: Boolean = false,
  val validate: (() -> String?)? = null,
  val content: ContentSlot? = null,
)

fun resolveStepperStepStatus(
  index: Int,
  currentStep: Int,
  step: StepperFeatureStep,
): StepperStepStatus =
  when {
    !step.error.isNullOrBlank() -> StepperStepStatus.Error
    step.completed || index < currentStep -> StepperStepStatus.Completed
    index == currentStep -> StepperStepStatus.Current
    else -> StepperStepStatus.Pending
  }

fun computeStepperProgress(
  currentStep: Int,
  totalSteps: Int,
): Float {
  if (totalSteps <= 1) return 1f
  return (currentStep.toFloat() / (totalSteps - 1).toFloat()).coerceIn(0f, 1f)
}

@Composable
fun MoleculeStepperFeature(
  steps: List<StepperFeatureStep>,
  initialStep: Int = 0,
  linear: Boolean = true,
  orientation: Orientation = Orientation.Horizontal,
  variant: StepperVisualVariant = StepperVisualVariant.Dots,
  onStepChange: ((Int) -> Unit)? = null,
  onComplete: (() -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  require(steps.isNotEmpty()) { "MoleculeStepperFeature requires at least one step" }
  val gap = LocalTokens.current.gap
  var completedIds by remember(steps) { mutableStateOf(steps.filter { it.completed }.map { it.id }.toSet()) }
  var validationErrors by remember(steps) { mutableStateOf<Map<String, String>>(emptyMap()) }
  var completedAll by remember(steps) { mutableStateOf(false) }

  val controller =
    remember(steps.map { it.id }, initialStep, orientation) {
      DefaultStepper.createStepper(
        StepperOptions(
          steps =
            steps.map { s ->
              Step(
                label = s.label,
                description = s.description,
                optional = s.optional,
                error = s.error,
                completed = s.completed,
              )
            },
          activeStep = initialStep.coerceIn(0, steps.lastIndex),
          orientation = orientation,
          linear = false,
          onStepChange = { idx -> onStepChange?.invoke(idx) },
        ),
      )
    }

  val activeIndex = controller.activeStep.coerceIn(0, steps.lastIndex)
  val activeStep = steps[activeIndex]
  val isLastStep = activeIndex == steps.lastIndex

  fun canReach(targetIndex: Int): Boolean {
    if (!linear || targetIndex <= activeIndex) return true
    return (0 until targetIndex).all { idx ->
      val s = steps[idx]
      s.optional || s.id in completedIds
    }
  }

  fun validateCurrent(): Boolean {
    val err = activeStep.validate?.invoke() ?: activeStep.error
    return if (!err.isNullOrBlank()) {
      validationErrors = validationErrors + (activeStep.id to err)
      false
    } else {
      validationErrors = validationErrors - activeStep.id
      true
    }
  }

  fun stepIndicator(step: StepperFeatureStep): StepperFeatureStep {
    val liveError = validationErrors[step.id] ?: step.error
    val isDone = step.id in completedIds
    return step.copy(error = liveError, completed = isDone)
  }

  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap)) {
    when (variant) {
      StepperVisualVariant.Bar -> {
        val progress = computeStepperProgress(activeIndex, steps.size)
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 4)) {
          Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(activeStep.label, style = MaterialTheme.typography.titleMedium)
            Text("${activeIndex + 1} / ${steps.size}", style = MaterialTheme.typography.labelMedium)
          }
          LinearProgressIndicator(progress = { progress }, modifier = Modifier.fillMaxWidth())
        }
      }
      StepperVisualVariant.Dots, StepperVisualVariant.Cards -> {
        val stepItems: ContentSlot = {
          steps.forEachIndexed { index, rawStep ->
            val step = stepIndicator(rawStep)
            val status = resolveStepperStepStatus(index, activeIndex, step)
            val clickable =
              when (variant) {
                StepperVisualVariant.Cards -> status == StepperStepStatus.Completed && canReach(index)
                StepperVisualVariant.Dots -> canReach(index)
                StepperVisualVariant.Bar -> false
              }
            val badgeText =
              when (status) {
                StepperStepStatus.Completed -> "✓"
                StepperStepStatus.Error -> "!"
                StepperStepStatus.Current, StepperStepStatus.Pending -> (index + 1).toString()
              }
            val tone =
              when (status) {
                StepperStepStatus.Completed -> Tone.Success
                StepperStepStatus.Current -> Tone.Primary
                StepperStepStatus.Error -> Tone.Error
                StepperStepStatus.Pending -> Tone.Neutral
              }
            val border =
              if (status == StepperStepStatus.Current) {
                BorderStroke(1.dp, MaterialTheme.colorScheme.primary)
              } else {
                BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)
              }
            Surface(
              modifier =
                Modifier
                  .semantics { selected = status == StepperStepStatus.Current }
                  .let { base -> if (clickable) base.clickable(role = Role.Tab) { controller.goTo(index) } else base },
              shape = RoundedCornerShape(8.dp),
              border = if (variant == StepperVisualVariant.Cards) border else null,
            ) {
              Row(
                Modifier.padding(gap / 2),
                horizontalArrangement = Arrangement.spacedBy(gap / 2),
                verticalAlignment = Alignment.CenterVertically,
              ) {
                MoleculeStatusBadge(badgeText, tone)
                Column {
                  Text(step.label, style = MaterialTheme.typography.titleSmall)
                  step.description?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                }
              }
            }
          }
        }
        if (orientation == Orientation.Horizontal) {
          Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(gap / 2),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            stepItems()
          }
        } else {
          Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
            stepItems()
          }
        }
      }
    }

    MoleculeCard {
      Text(activeStep.label, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
      activeStep.description?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
      activeStep.content?.invoke()
      val activeError = validationErrors[activeStep.id] ?: activeStep.error
      if (!activeError.isNullOrBlank()) {
        Text(activeError, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
      }
      if (completedAll) {
        MoleculeStatusBadge(t("stepper.completed", "All steps completed"), Tone.Success)
      }
    }

    Row(
      Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.SpaceBetween,
      verticalAlignment = Alignment.CenterVertically,
    ) {
      OutlinedButton(
        onClick = { controller.previous() },
        enabled = activeIndex > 0,
      ) {
        Text(t("stepper.back", "Back"))
      }

      Row(horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
        if (activeStep.optional && !isLastStep) {
          TextButton(onClick = {
            validationErrors = validationErrors - activeStep.id
            controller.next()
          }) {
            Text(t("stepper.skip", "Skip"))
          }
        }
        Button(onClick = {
          if (!validateCurrent()) return@Button
          completedIds = completedIds + activeStep.id
          if (isLastStep) {
            completedAll = true
            onComplete?.invoke()
          } else {
            controller.next()
          }
        }) {
          Text(
            if (isLastStep) {
              t("stepper.complete", "Complete")
            } else {
              t("stepper.next", "Next")
            },
          )
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 20. Storefront Chrome Feature (storefront-chrome-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

data class StorefrontNavLink(
  val to: String,
  val label: String,
  val active: Boolean = false,
)

data class StorefrontCategory(
  val id: String,
  val label: String,
  val active: Boolean = false,
)

data class StorefrontFooterColumn(
  val heading: String,
  val links: List<StorefrontNavLink>,
)

data class StorefrontPromoBanner(
  val headline: String,
  val subtext: String? = null,
  val ctaLabel: String? = null,
  val ctaTo: String? = null,
)

@Composable
fun MoleculeStorefrontAnnouncementBar(
  message: String,
  ctaLabel: String? = null,
  ctaTo: String? = null,
  onNavigate: ((String) -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  Surface(modifier.fillMaxWidth(), color = MaterialTheme.colorScheme.primaryContainer) {
    Row(
      Modifier.fillMaxWidth().padding(horizontal = gap, vertical = gap / 2),
      horizontalArrangement = Arrangement.Center,
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(message, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onPrimaryContainer)
      if (!ctaLabel.isNullOrBlank() && !ctaTo.isNullOrBlank() && onNavigate != null) {
        TextButton(onClick = { onNavigate(ctaTo) }) {
          Text(ctaLabel)
        }
      }
    }
  }
}

@Composable
fun MoleculeStorefrontFooter(
  brand: String,
  copyright: String,
  tagline: String? = null,
  columns: List<StorefrontFooterColumn> = emptyList(),
  onNavigate: (String) -> Unit = {},
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  Surface(modifier.fillMaxWidth(), color = MaterialTheme.colorScheme.surfaceVariant) {
    Column(Modifier.fillMaxWidth().padding(gap), verticalArrangement = Arrangement.spacedBy(gap)) {
      Column(verticalArrangement = Arrangement.spacedBy(gap / 4)) {
        Text(brand, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
        tagline?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
      }
      if (columns.isNotEmpty()) {
        FlowRow(
          Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(gap * 2),
          verticalArrangement = Arrangement.spacedBy(gap),
        ) {
          for (col in columns) {
            Column(verticalArrangement = Arrangement.spacedBy(gap / 4)) {
              Text(col.heading, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
              for (link in col.links) {
                TextButton(onClick = { onNavigate(link.to) }) {
                  Text(link.label)
                }
              }
            }
          }
        }
      }
      HorizontalDivider()
      Text(copyright, style = MaterialTheme.typography.bodySmall)
    }
  }
}

@Composable
fun MoleculeStorefrontChrome(
  brand: String,
  onNavigate: (String) -> Unit,
  announcementMessage: String? = null,
  announcementCtaLabel: String? = null,
  announcementCtaTo: String? = null,
  navLinks: List<StorefrontNavLink> = emptyList(),
  categories: List<StorefrontCategory> = emptyList(),
  onCategorySelect: ((StorefrontCategory) -> Unit)? = null,
  onSearchClick: (() -> Unit)? = null,
  cartItemCount: Int = 0,
  onCartClick: (() -> Unit)? = null,
  promoBanner: StorefrontPromoBanner? = null,
  footerColumns: List<StorefrontFooterColumn> = emptyList(),
  footerTagline: String? = null,
  copyright: String = "",
  isAuthenticated: Boolean = false,
  profileInitials: String? = null,
  onAccountClick: (() -> Unit)? = null,
  onSignOut: (() -> Unit)? = null,
  modifier: Modifier = Modifier,
  content: ContentSlot,
) {
  val gap = LocalTokens.current.gap
  var accountMenuOpen by remember { mutableStateOf(false) }

  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
    if (!announcementMessage.isNullOrBlank()) {
      MoleculeStorefrontAnnouncementBar(
        message = announcementMessage,
        ctaLabel = announcementCtaLabel,
        ctaTo = announcementCtaTo,
        onNavigate = onNavigate,
      )
    }

    Row(
      Modifier.fillMaxWidth().padding(horizontal = gap, vertical = gap / 2),
      horizontalArrangement = Arrangement.spacedBy(gap / 2),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      TextButton(onClick = { onNavigate("/") }) {
        Text(brand, style = MaterialTheme.typography.titleLarge)
      }
      Row(
        Modifier.weight(1f).horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(gap / 4),
      ) {
        for (link in navLinks) {
          FilterChip(
            selected = link.active,
            onClick = { onNavigate(link.to) },
            label = { Text(link.label) },
          )
        }
      }
      if (onSearchClick != null) {
        OutlinedButton(onClick = onSearchClick) {
          Text(t("storefront.search", "Search"))
        }
      }
      if (onCartClick != null) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(gap / 4)) {
          Button(onClick = onCartClick) {
            Text(t("storefront.cart", "Cart"))
          }
          if (cartItemCount > 0) {
            MoleculeNotificationBadge(count = cartItemCount)
          }
        }
      }
      if (onAccountClick != null || onSignOut != null) {
        Box {
          val accountLabel =
            profileInitials?.takeIf { it.isNotBlank() }
              ?: if (isAuthenticated) t("storefront.account", "Account") else t("storefront.signIn", "Sign in")
          TextButton(onClick = { accountMenuOpen = true }) {
            Text(accountLabel)
          }
          DropdownMenu(expanded = accountMenuOpen, onDismissRequest = { accountMenuOpen = false }) {
            if (onAccountClick != null) {
              DropdownMenuItem(
                text = { Text(if (isAuthenticated) t("storefront.profile", "Profile") else t("storefront.signIn", "Sign in")) },
                onClick = {
                  accountMenuOpen = false
                  onAccountClick()
                },
              )
            }
            if (isAuthenticated && onSignOut != null) {
              DropdownMenuItem(
                text = { Text(t("storefront.signOut", "Sign out")) },
                onClick = {
                  accountMenuOpen = false
                  onSignOut()
                },
              )
            }
          }
        }
      }
    }

    if (categories.isNotEmpty()) {
      Row(
        Modifier
          .fillMaxWidth()
          .horizontalScroll(rememberScrollState())
          .padding(horizontal = gap),
        horizontalArrangement = Arrangement.spacedBy(gap / 2),
      ) {
        for (category in categories) {
          FilterChip(
            selected = category.active,
            onClick = { onCategorySelect?.invoke(category) },
            label = { Text(category.label) },
          )
        }
      }
    }

    if (promoBanner != null) {
      MoleculeCtaCard(
        title = promoBanner.headline,
        description = promoBanner.subtext,
        action =
          if (!promoBanner.ctaLabel.isNullOrBlank() && !promoBanner.ctaTo.isNullOrBlank()) {
            { Button(onClick = { onNavigate(promoBanner.ctaTo) }) { Text(promoBanner.ctaLabel) } }
          } else {
            null
          },
      )
    }

    Box(Modifier.fillMaxWidth().padding(horizontal = gap)) {
      content()
    }

    if (footerColumns.isNotEmpty() || copyright.isNotBlank()) {
      MoleculeStorefrontFooter(
        brand = brand,
        copyright = copyright,
        tagline = footerTagline,
        columns = footerColumns,
        onNavigate = onNavigate,
      )
    }
  }
}

// ---------------------------------------------------------------------------
// 21. Timeline Feature (timeline-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

enum class TimelineEntryStatus(
  val tone: Tone,
  val marker: String,
) {
  Completed(Tone.Success, "✓"),
  Active(Tone.Primary, "●"),
  Pending(Tone.Neutral, "○"),
  Warning(Tone.Warning, "!"),
  Error(Tone.Error, "✕"),
}

data class TimelineFeatureEntry(
  val id: String,
  val dateGroup: String,
  val timestamp: String,
  val title: String,
  val summary: String? = null,
  val details: String? = null,
  val category: String? = null,
  val status: TimelineEntryStatus = TimelineEntryStatus.Completed,
)

fun groupTimelineEntries(
  entries: List<TimelineFeatureEntry>,
  activeCategory: String? = null,
  activeStatus: TimelineEntryStatus? = null,
): Map<String, List<TimelineFeatureEntry>> {
  val grouped = linkedMapOf<String, MutableList<TimelineFeatureEntry>>()
  for (entry in entries) {
    if (activeCategory != null && entry.category != activeCategory) continue
    if (activeStatus != null && entry.status != activeStatus) continue
    grouped.getOrPut(entry.dateGroup) { mutableListOf() }.add(entry)
  }
  return grouped
}

@Composable
fun MoleculeTimelineFeature(
  entries: List<TimelineFeatureEntry>,
  showFilters: Boolean = true,
  initialCategory: String? = null,
  emptyState: ContentSlot? = null,
  onEntryClick: ((TimelineFeatureEntry) -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  var selectedCategory by remember(initialCategory) { mutableStateOf(initialCategory) }
  var selectedStatus by remember { mutableStateOf<TimelineEntryStatus?>(null) }
  var expandedIds by remember { mutableStateOf(emptySet<String>()) }

  val categories = remember(entries) { entries.mapNotNull { it.category }.distinct() }
  val grouped =
    remember(entries, selectedCategory, selectedStatus) {
      groupTimelineEntries(entries, selectedCategory, selectedStatus)
    }

  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
    if (showFilters && (categories.isNotEmpty() || entries.isNotEmpty())) {
      FlowRow(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(gap / 2),
        verticalArrangement = Arrangement.spacedBy(gap / 4),
      ) {
        if (categories.isNotEmpty()) {
          FilterChip(
            selected = selectedCategory == null,
            onClick = { selectedCategory = null },
            label = { Text(t("timeline.filterAll", "All")) },
          )
          for (cat in categories) {
            FilterChip(
              selected = selectedCategory == cat,
              onClick = { selectedCategory = if (selectedCategory == cat) null else cat },
              label = { Text(cat) },
            )
          }
        }
        for (status in TimelineEntryStatus.entries) {
          if (entries.any { it.status == status }) {
            FilterChip(
              selected = selectedStatus == status,
              onClick = { selectedStatus = if (selectedStatus == status) null else status },
              label = { Text(status.name) },
            )
          }
        }
      }
    }

    if (grouped.isEmpty()) {
      if (emptyState != null) {
        emptyState()
      } else {
        MoleculeEmptyState(title = t("timeline.empty", "No timeline events"))
      }
    } else {
      grouped.forEach { (dateGroup, groupEntries) ->
        Text(dateGroup, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
          groupEntries.forEachIndexed { index, entry ->
            val isLast = index == groupEntries.lastIndex
            val isExpanded = entry.id in expandedIds
            val markerColor = LocalTokens.current.color(entry.status.tone.key)
            Row(
              Modifier.fillMaxWidth(),
              horizontalArrangement = Arrangement.spacedBy(gap / 2),
              verticalAlignment = Alignment.Top,
            ) {
              Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Surface(
                  modifier = Modifier.size(24.dp),
                  shape = CircleShape,
                  color = markerColor,
                ) {
                  Box(contentAlignment = Alignment.Center) {
                    Text(entry.status.marker, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onPrimary)
                  }
                }
                if (!isLast) {
                  Box(
                    Modifier
                      .width(2.dp)
                      .height(28.dp)
                      .background(MaterialTheme.colorScheme.outlineVariant),
                  )
                }
              }

              Card(
                Modifier
                  .weight(1f)
                  .let { base ->
                    if (onEntryClick != null) base.clickable(role = Role.Button) { onEntryClick(entry) } else base
                  },
              ) {
                Column(Modifier.padding(gap / 2), verticalArrangement = Arrangement.spacedBy(gap / 4)) {
                  Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                  ) {
                    Text(entry.title, style = MaterialTheme.typography.titleSmall)
                    Text(entry.timestamp, style = MaterialTheme.typography.labelSmall)
                  }
                  entry.summary?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
                  if (!entry.details.isNullOrBlank()) {
                    TextButton(onClick = {
                      expandedIds = if (isExpanded) expandedIds - entry.id else expandedIds + entry.id
                    }) {
                      Text(
                        if (isExpanded) {
                          t("timeline.hideDetails", "Hide details")
                        } else {
                          t("timeline.showDetails", "Show details")
                        },
                      )
                    }
                    if (isExpanded) {
                      Text(entry.details, style = MaterialTheme.typography.bodySmall)
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
