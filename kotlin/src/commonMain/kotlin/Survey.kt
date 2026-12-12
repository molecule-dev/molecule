package dev.molecule
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.datetime.LocalDate
import kotlin.math.abs
import kotlin.math.round

sealed interface QuestionType {
  data class Choice(
    val options: Map<String, String>,
    val multiple: Boolean = false,
  ) : QuestionType

  data class BooleanChoice(
    val yes: String? = null,
    val no: String? = null,
  ) : QuestionType

  data class Written(
    val lines: Int = 1,
    val limit: Int = Int.MAX_VALUE,
    val placeholder: String = "",
  ) : QuestionType {
    init {
      require(lines > 0 && limit >= 0)
    }
  }

  data class Numeric(
    val min: Double? = null,
    val max: Double? = null,
    val step: Double? = null,
    val unit: String? = null,
  ) : QuestionType {
    init {
      require((step == null || step > 0) && (min == null || max == null || min <= max))
    }
  }

  data class Scale(
    val range: IntRange = 1..5,
    val low: String? = null,
    val high: String? = null,
  ) : QuestionType {
    init {
      require(!range.isEmpty())
    }

    companion object {
      fun nps(
        low: String? = null,
        high: String? = null,
      ) = Scale(0..10, low, high)
    }
  }

  data class Date(
    val min: LocalDate? = null,
    val max: LocalDate? = null,
  ) : QuestionType

  data class Upload(
    val picker: FilePickerProvider,
    val options: FilePickerOptions,
  ) : QuestionType

  data class Matrix(
    val rows: Map<String, String>,
    val columns: Map<String, String>,
  ) : QuestionType
}

data class SurveyQuestion(
  val id: String,
  val prompt: String,
  val type: QuestionType,
  val required: Boolean = false,
  val description: String? = null,
  val helpText: String? = null,
)

sealed interface SurveyAnswer {
  data class Single(
    val value: String,
  ) : SurveyAnswer

  data class Multiple(
    val values: List<String>,
  ) : SurveyAnswer

  data class Truth(
    val value: Boolean,
  ) : SurveyAnswer

  data class Written(
    val value: String,
  ) : SurveyAnswer

  data class Numeric(
    val value: Double,
  ) : SurveyAnswer

  data class Rating(
    val value: Int,
  ) : SurveyAnswer

  data class Date(
    val value: LocalDate,
  ) : SurveyAnswer

  data class Files(
    val files: List<PickedFile>,
  ) : SurveyAnswer

  data class Grid(
    val cells: Map<String, String>,
  ) : SurveyAnswer
}

fun SurveyQuestion.accepts(answer: SurveyAnswer?): Boolean {
  if (answer == null)return !required
  return when (val kind = type) {
    is QuestionType.Choice ->
      if (kind.multiple) {
        answer is SurveyAnswer.Multiple && (!required || answer.values.isNotEmpty()) &&
          answer.values.all { it in kind.options } && answer.values.distinct().size == answer.values.size
      } else {
        answer is SurveyAnswer.Single && answer.value in kind.options
      }
    is QuestionType.BooleanChoice -> answer is SurveyAnswer.Truth
    is QuestionType.Written ->
      answer is SurveyAnswer.Written && (!required || answer.value.isNotBlank()) &&
        answer.value.length <= kind.limit
    is QuestionType.Scale -> answer is SurveyAnswer.Rating && answer.value in kind.range
    is QuestionType.Numeric -> {
      if (answer !is SurveyAnswer.Numeric)return false
      val n = answer.value
      val steps = (n - (kind.min ?: 0.0)) / (kind.step ?: 1.0)
      n.isFinite() && (kind.min == null || n >= kind.min) && (kind.max == null || n <= kind.max) &&
        (kind.step == null || abs(round(steps) - steps) < 1e-8)
    }
    is QuestionType.Date ->
      answer is SurveyAnswer.Date && (kind.min == null || answer.value >= kind.min) &&
        (kind.max == null || answer.value <= kind.max)
    is QuestionType.Upload ->
      answer is SurveyAnswer.Files && (!required || answer.files.isNotEmpty()) &&
        (kind.options.multiple || answer.files.size <= 1) && answer.files.all(kind.options::accepts)
    is QuestionType.Matrix ->
      answer is SurveyAnswer.Grid && (!required || answer.cells.keys == kind.rows.keys) &&
        answer.cells.all { (row, col) -> row in kind.rows && col in kind.columns }
  }
}

@Composable
fun MoleculeSurveyQuestion(
  question: SurveyQuestion,
  value: SurveyAnswer? = null,
  onChange: (SurveyAnswer?) -> Unit = {},
  readOnly: Boolean = false,
  modifier: Modifier = Modifier,
  onSubmit: ((SurveyAnswer?) -> Unit)? = null,
) {
  var invalid by remember(question.id) { mutableStateOf(false) }
  var picking by remember(question.id) { mutableStateOf(false) }
  val scope = rememberCoroutineScope()

  fun change(answer: SurveyAnswer?) {
    if (!readOnly) {
      invalid = false
      onChange(answer)
    }
  }
  var field by remember(question.id) {
    mutableStateOf(
      when (value) {
        is SurveyAnswer.Numeric -> value.value.toString()
        is SurveyAnswer.Date -> value.value.toString()
        else -> ""
      },
    )
  }
  androidx.compose.runtime.LaunchedEffect(question.id, value) {
    when (value) {
      is SurveyAnswer.Numeric -> {
        if (field.toDoubleOrNull() != value.value) field = value.value.toString()
      }
      is SurveyAnswer.Date -> {
        if (field != value.value.toString()) field = value.value.toString()
      }
      null -> {
        if (field.isNotEmpty() && !invalid) field = ""
      }
      else -> Unit
    }
  }
  androidx.compose.foundation.layout.Box(modifier) {
    MoleculeCard {
      Column(Modifier.verticalScroll(rememberScrollState())) {
        Text(question.prompt, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
        if (question.required)Text(t("surveyQuestion.requiredIndicator", "required"))
        question.description?.let { Text(it) }
        when (val kind = question.type) {
          is QuestionType.Choice ->
            FlowRow {
              val current = (value as? SurveyAnswer.Multiple)?.values.orEmpty()
              for ((id, label) in kind.options) {
                val active = if (kind.multiple)id in current else (value as? SurveyAnswer.Single)?.value == id
                FilterChip(active, {
                  if (kind.multiple) {
                    change(SurveyAnswer.Multiple(if (active)current - id else current + id))
                  } else {
                    change(SurveyAnswer.Single(id))
                  }
                }, { Text(label) }, enabled = !readOnly)
              }
            }
          is QuestionType.BooleanChoice ->
            Row {
              val yes = kind.yes ?: t("surveyQuestion.trueFalse.true", "True")
              val no = kind.no ?: t("surveyQuestion.trueFalse.false", "False")
              for (v in listOf(true, false)) {
                FilterChip(
                  value == SurveyAnswer.Truth(v),
                  { change(SurveyAnswer.Truth(v)) },
                  { Text(if (v)yes else no) },
                  enabled = !readOnly,
                )
              }
            }
          is QuestionType.Written ->
            OutlinedTextField((value as? SurveyAnswer.Written)?.value.orEmpty(), {
              change(SurveyAnswer.Written(it.take(kind.limit)))
            }, readOnly = readOnly, singleLine = kind.lines == 1, minLines = kind.lines, label = {
              Text(question.prompt)
            }, placeholder = { Text(kind.placeholder) })
          is QuestionType.Numeric, is QuestionType.Date -> {
            OutlinedTextField(field, {
              field = it
              val answer =
                if (kind is QuestionType.Numeric) {
                  it.toDoubleOrNull()?.let { number -> SurveyAnswer.Numeric(number) }
                } else {
                  runCatching { SurveyAnswer.Date(LocalDate.parse(it)) }.getOrNull()
                }
              change(answer)
              invalid = it.isNotBlank() && (answer == null || !question.accepts(answer))
            }, readOnly = readOnly, label = { Text(question.prompt) }, singleLine = true)
            if (kind is QuestionType.Numeric)kind.unit?.let { Text(it) }
          }
          is QuestionType.Scale -> {
            val isNps = kind.range.first == 0 && kind.range.last == 10
            val lowLabel = kind.low ?: if (isNps) t("surveyQuestion.nps.low", "Not at all likely") else null
            val highLabel = kind.high ?: if (isNps) t("surveyQuestion.nps.high", "Extremely likely") else null
            lowLabel?.let { Text(it) }
            FlowRow {
              for (n in kind.range) {
                FilterChip(value == SurveyAnswer.Rating(n), { change(SurveyAnswer.Rating(n)) }, { Text(n.toString()) }, enabled = !readOnly)
              }
            }
            highLabel?.let { Text(it) }
          }
          is QuestionType.Matrix -> {
            val cells = (value as? SurveyAnswer.Grid)?.cells.orEmpty()
            for ((row, label) in kind.rows) {
              Text(label)
              FlowRow {
                for ((column, name) in kind.columns) {
                  FilterChip(
                    cells[row] == column,
                    { change(SurveyAnswer.Grid(cells + (row to column))) },
                    { Text(name) },
                    enabled = !readOnly,
                  )
                }
              }
            }
          }
          is QuestionType.Upload -> {
            val files = (value as? SurveyAnswer.Files)?.files.orEmpty()
            files.forEachIndexed { index, file ->
              TextButton({
                change(
                  SurveyAnswer.Files(
                    files.filterIndexed {
                      i,
                      _,
                      ->
                      i != index
                    },
                  ),
                )
              }, enabled = !readOnly) { Text(file.name) }
            }
            Button(enabled = !readOnly && !picking, onClick = {
              picking = true
              scope.launch {
                try {
                  val chosen = kind.picker.pickFiles(kind.options.copy(includeRejected = true))
                  if (chosen.isNotEmpty()) {
                    val accepted = kind.options.select(chosen.filter(kind.options::accepts))
                    if (accepted.size != chosen.size)invalid = true else change(SurveyAnswer.Files(accepted))
                  }
                } catch (cancelled: CancellationException) {
                  throw cancelled
                } catch (ex: Exception) {
                  invalid = true
                } finally {
                  picking = false
                }
              }
            }) { Text(t("surveyQuestion.choose", "Choose files")) }
          }
        }
        question.helpText?.let { Text(it) }
        if (invalid) {
          Text(
            t("surveyQuestion.invalid", "Check your answer"),
            Modifier.semantics {
              liveRegion = LiveRegionMode.Polite
            },
            color = MaterialTheme.colorScheme.error,
          )
        }
        if (!readOnly && onSubmit != null) {
          Button(enabled = !picking, onClick = {
            val malformed =
              (question.type is QuestionType.Numeric || question.type is QuestionType.Date) && field.isNotBlank() && value == null
            invalid = malformed || !question.accepts(value)
            if (!invalid) onSubmit(value)
          }) { Text(t("surveyQuestion.submit", "Submit")) }
        }
      }
    }
  }
}
