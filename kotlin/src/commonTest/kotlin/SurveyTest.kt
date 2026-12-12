package dev.molecule
import kotlinx.datetime.LocalDate
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class SurveyTest {
  @Test fun validatesEveryQuestionKindIncludingZeroFalseAndEmptyResponses() {
    fun verify(
      type: QuestionType,
      valid: SurveyAnswer,
      invalid: SurveyAnswer,
    ) {
      val question = SurveyQuestion("id", "Question", type, required = true)
      assertTrue(question.accepts(valid), type.toString())
      assertFalse(question.accepts(invalid))
      assertFalse(question.accepts(null))
      assertTrue(question.copy(required = false).accepts(null))
    }
    val choices = mapOf("a" to "One", "b" to "Two")
    verify(QuestionType.Choice(choices), SurveyAnswer.Single("a"), SurveyAnswer.Single("bad"))
    verify(QuestionType.Choice(choices, true), SurveyAnswer.Multiple(listOf("b", "a")), SurveyAnswer.Multiple(listOf("a", "a")))
    verify(QuestionType.BooleanChoice(), SurveyAnswer.Truth(false), SurveyAnswer.Single("false"))
    verify(QuestionType.Written(limit = 4), SurveyAnswer.Written("yes"), SurveyAnswer.Written("     "))
    verify(QuestionType.Written(5), SurveyAnswer.Written("one\ntwo"), SurveyAnswer.Written(" "))
    verify(QuestionType.Numeric(-0.2, 0.5, 0.1), SurveyAnswer.Numeric(0.0), SurveyAnswer.Numeric(0.15))
    verify(QuestionType.Scale(), SurveyAnswer.Rating(5), SurveyAnswer.Rating(0))
    verify(QuestionType.Scale.nps(), SurveyAnswer.Rating(0), SurveyAnswer.Rating(11))
    val date = LocalDate(2025, 5, 1)
    verify(QuestionType.Date(min = date), SurveyAnswer.Date(date), SurveyAnswer.Date(LocalDate(2024, 5, 1)))
    val file = PickedFile("note.txt", 2, "text/plain") { "hi".encodeToByteArray() }
    val upload = QuestionType.Upload(FilePickerProvider { listOf(file) }, FilePickerOptions(".txt", maxSize = 2))
    verify(upload, SurveyAnswer.Files(listOf(file)), SurveyAnswer.Files(listOf(file.copy(size = 3))))
    verify(QuestionType.Matrix(choices, choices), SurveyAnswer.Grid(mapOf("a" to "b", "b" to "a")), SurveyAnswer.Grid(mapOf("a" to "b")))
  }
}
