package dev.molecule

import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class EditorTest {
  @Test
  fun editorKeepsUnsavedChangesAndPerFileCursor() {
    val editor = CodeEditor()
    val events = mutableListOf<EditorChange>()
    val unsubscribe = editor.onChange { events.add(it) }
    editor.openFile(EditorFile("a", "old", isPreview = true))
    editor.openFile(EditorFile("src/b", "two", isPreview = true))
    assertEquals(listOf("b"), editor.tabs.map { it.label })
    editor.update("src/b", TextFieldValue("two\nmore"))
    assertTrue(editor.tabs.single().isDirty)
    assertFalse(editor.tabs.single().isPreview)
    editor.moveCursor(EditorPosition(2, 3))
    assertEquals(6, editor.value?.selection?.start)
    assertFailsWith<IllegalArgumentException> { editor.moveCursor(EditorPosition(2, 6)) }
    editor.openFile(EditorFile("c", "three", isPreview = true))
    editor.openFile(EditorFile("src/b", "stale"))
    assertEquals("two\nmore", editor.value?.text)
    assertEquals(EditorPosition(2, 3), editor.cursor())
    editor.update("src/b", TextFieldValue("other"), silent = true)
    editor.update("src/b", TextFieldValue("saved"))
    editor.markSaved("src/b")
    assertFalse(editor.tabs.first().isDirty)
    unsubscribe()
    editor.update("src/b", TextFieldValue("later"))
    assertEquals(listOf(EditorChange("src/b", "two\nmore", 1), EditorChange("src/b", "saved", 3)), events)
    editor.closeFile("src/b")
    assertEquals("c", editor.activeFile)
    editor.dispose()
    assertTrue(editor.tabs.isEmpty())
    assertNull(editor.value)
  }

  @Test
  fun formattingSplitsOverlapsAndEscapesHtml() {
    val original = TextFieldValue("a<&b", TextRange(4, 0))
    val bold = original.formatSelection(TextFormat.Bold)
    assertEquals("<strong>a&lt;&amp;b</strong>", bold.annotatedString.toRichHtml())
    assertEquals(original.selection, bold.selection)
    val middle = bold.copy(selection = TextRange(1, 3))
    val partial = middle.formatSelection(TextFormat.Bold)
    assertEquals("<strong>a</strong>&lt;&amp;<strong>b</strong>", partial.annotatedString.toRichHtml())
    val mixed = middle.formatSelection(TextFormat.Italic)
    assertEquals("<strong>a</strong><strong><em>&lt;&amp;</em></strong><strong>b</strong>", mixed.annotatedString.toRichHtml())
    assertEquals(partial.annotatedString.toRichHtml(), mixed.formatSelection(TextFormat.Clean).annotatedString.toRichHtml())
    val cursor = bold.copy(selection = TextRange(2))
    assertEquals(cursor, cursor.formatSelection(TextFormat.Clean))
  }
}
