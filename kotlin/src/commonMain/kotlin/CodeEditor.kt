package dev.molecule

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.TextFieldValue

data class EditorPosition(
  val line: Int,
  val column: Int,
)

data class EditorFile(
  val path: String,
  val content: String,
  val language: String? = null,
  val isPreview: Boolean = false,
  val isDirty: Boolean = false,
)

data class EditorChange(
  val path: String,
  val content: String,
  val version: Int,
)

data class EditorTab(
  val path: String,
  val label: String,
  val isActive: Boolean,
  val isDirty: Boolean,
  val isPreview: Boolean,
)

private data class Document(
  val file: EditorFile,
  val value: TextFieldValue,
  val version: Int = 0,
)

class CodeEditor {
  private val documents = mutableStateMapOf<String, Document>()
  private var paths by mutableStateOf(emptyList<String>())
  private val listeners = mutableSetOf<(EditorChange) -> Unit>()
  var activeFile by mutableStateOf<String?>(null)
    private set
  var readOnly by mutableStateOf(false)
  val value get() = activeFile?.let { documents[it]?.value }
  val tabs get() =
    paths.map { path ->
      val file = documents.getValue(path).file
      EditorTab(path, path.substringAfterLast('/'), path == activeFile, file.isDirty, file.isPreview)
    }

  fun openFile(file: EditorFile) {
    require(file.path.isNotBlank())
    if (file.path !in documents) {
      if (file.isPreview) tabs.firstOrNull { it.isPreview && !it.isDirty }?.let { closeFile(it.path) }
      documents[file.path] = Document(file, TextFieldValue(file.content))
      paths = paths + file.path
    }
    activeFile = file.path
  }

  fun closeFile(path: String) {
    val index = paths.indexOf(path)
    if (index < 0) return
    documents.remove(path)
    paths = paths - path
    if (activeFile == path) activeFile = paths.getOrNull(index) ?: paths.lastOrNull()
  }

  fun setActiveTab(path: String) {
    require(path in documents)
    activeFile = path
  }

  fun onChange(listener: (EditorChange) -> Unit): () -> Unit {
    listeners.add(listener)
    return { listeners.remove(listener) }
  }

  fun update(
    path: String,
    value: TextFieldValue,
    silent: Boolean = false,
  ) {
    val doc = documents.getValue(path)
    val changed = doc.value.text != value.text
    if (!changed) {
      documents[path] = doc.copy(value = value)
      return
    }
    val version = doc.version + 1
    documents[path] = Document(doc.file.copy(content = value.text, isPreview = false, isDirty = true), value, version)
    if (!silent) listeners.toList().forEach { it(EditorChange(path, value.text, version)) }
  }

  fun markSaved(path: String) {
    val doc = documents.getValue(path)
    documents[path] = doc.copy(file = doc.file.copy(isDirty = false))
  }

  fun cursor(): EditorPosition? {
    val current = value ?: return null
    val prefix = current.text.take(current.selection.end)
    return EditorPosition(1 + prefix.count { it == '\n' }, prefix.length - prefix.lastIndexOf('\n'))
  }

  fun moveCursor(position: EditorPosition) {
    val path = activeFile ?: return
    val current = documents.getValue(path).value
    val lines = current.text.split('\n')
    val line = position.line - 1
    require(line in lines.indices && position.column in 1..lines[line].length + 1)
    val offset = lines.take(line).sumOf { it.length + 1 } + position.column - 1
    update(path, current.copy(selection = TextRange(offset)))
  }

  fun dispose() {
    listeners.clear()
    documents.clear()
    activeFile = null
    paths = emptyList()
  }
}

@Composable
fun MoleculeCodeEditor(
  editor: CodeEditor,
  modifier: Modifier = Modifier,
) {
  val path = editor.activeFile ?: return
  val tabs = editor.tabs
  Column(modifier) {
    MoleculeTabs(
      tabs.map {
        if (it.isDirty) "*" + it.label else it.label
      },
      tabs.indexOfFirst { it.isActive },
    ) { editor.setActiveTab(tabs[it].path) }
    OutlinedTextField(
      value = editor.value ?: return@Column,
      onValueChange = { editor.update(path, it) },
      modifier = Modifier.fillMaxWidth(),
      readOnly = editor.readOnly,
      label = { Text(path) },
      textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
    )
  }
}
