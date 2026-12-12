package dev.molecule

import androidx.compose.ui.geometry.Offset
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class FeatureTest {
  @Test
  fun plotHandlesBothSignsEmptySeriesAndInvalidValues() {
    assertEquals(listOf(Offset(0f, 1f), Offset(0.5f, 0.5f), Offset(1f, 0f)), plot(listOf(-1.0, 0.0, 1.0)))
    assertEquals(listOf(Offset(0f, 0.5f)), plot(listOf(0.0)))
    assertEquals(emptyList(), plot(emptyList()))
    assertFailsWith<IllegalArgumentException> { plot(listOf(Double.NaN)) }
  }

  @Test
  fun boardRetainsOriginalStateAndEnforcesWorkLimit() {
    val task = BoardCard("first", "One")
    val original = listOf(Lane("todo", "Todo", listOf(task)), Lane("done", "Done", emptyList(), 1))
    val moved = original.move("first", "done", 0)
    assertEquals(listOf(task), original.first().cards)
    assertEquals(emptyList(), moved.first().cards)
    assertEquals(listOf(task), moved.last().cards)
    val full = listOf(original.first(), moved.last().copy(cards = listOf(BoardCard("other", "Other"))))
    assertFailsWith<IllegalArgumentException> { full.move("first", "done", 1) }
  }

  @Test
  fun inlineSpansAreBoundedAndDoNotInterpretHtml() {
    val parsed = inlineMarkdown("**bold** and `code` <br>")
    assertEquals("bold and code <br>", parsed.text)
    assertEquals(listOf(0 to 4, 9 to 13), parsed.spanStyles.map { it.start to it.end })
  }
}
