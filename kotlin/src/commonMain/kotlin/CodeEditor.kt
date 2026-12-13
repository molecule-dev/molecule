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

data class EditorSelection(
  val start: EditorPosition,
  val end: EditorPosition,
)

data class EditorConfig(
  val theme: String = "molecule-dark",
  val fontFamily: String = "monospace",
  val fontSize: Int = 14,
  val tabSize: Int = 2,
  val wordWrap: Boolean = false,
  val minimap: Boolean = true,
  val readOnly: Boolean = false,
  val scrollBeyondLastLine: Boolean = true,
  val folding: Boolean = true,
)

enum class EditorDiagnosticSeverity { Error, Warning, Info, Hint }

data class EditorDiagnostic(
  val path: String,
  val line: Int,
  val column: Int,
  val message: String,
  val severity: EditorDiagnosticSeverity = EditorDiagnosticSeverity.Error,
  val source: String? = null,
)

data class EditorDiagnosticsSummary(
  val errors: Int = 0,
  val warnings: Int = 0,
)

data class FixWithAIRequest(
  val path: String,
  val selectedCode: String,
  val contextCode: String,
  val diagnostics: List<EditorDiagnostic> = emptyList(),
)

data class DiffFile(
  val path: String,
  val original: String,
  val modified: String,
  val language: String? = null,
)

data class EditorTab(
  val path: String,
  val label: String,
  val isActive: Boolean,
  val isDirty: Boolean,
  val isPreview: Boolean,
  val isDiff: Boolean = false,
  val diagnostics: EditorDiagnosticsSummary = EditorDiagnosticsSummary(),
)

interface EditorProvider {
  val name: String

  fun mount(config: EditorConfig = EditorConfig())

  fun dispose()

  fun openFile(file: EditorFile)

  fun closeFile(path: String)

  fun getContent(path: String? = null): String?

  fun setContent(
    path: String,
    content: String,
  )

  fun setContentSilent(
    path: String,
    content: String,
  )

  fun getCursorPosition(): EditorPosition?

  fun setCursorPosition(position: EditorPosition)

  fun focus()

  fun onChange(listener: (EditorChange) -> Unit): () -> Unit

  val tabs: List<EditorTab>

  fun setActiveTab(path: String)

  fun updateConfig(config: EditorConfig)

  fun getConfig(): EditorConfig

  fun pinTab(path: String)

  fun markSaved(path: String)

  fun openDiff(diff: DiffFile) {}

  fun closeDiff(path: String) {}

  fun getDiagnostics(path: String? = null): List<EditorDiagnostic> = emptyList()
}

val codeEditorKey = Key<EditorProvider>("code-editor")

fun Registry.setCodeEditorProvider(provider: EditorProvider) = bond(codeEditorKey, provider)

fun Registry.getCodeEditorProvider(): EditorProvider? = get(codeEditorKey)

fun Registry.hasCodeEditorProvider(): Boolean = isBonded(codeEditorKey)

fun Registry.requireCodeEditorProvider(): EditorProvider =
  get(codeEditorKey) ?: error("Code editor provider not configured. Bond a code editor provider first.")

private data class Document(
  val file: EditorFile,
  val value: TextFieldValue,
  val version: Int = 0,
  val isDiff: Boolean = false,
)

class CodeEditor : EditorProvider {
  override val name: String = "compose"
  private val documents = mutableStateMapOf<String, Document>()
  private var paths by mutableStateOf(emptyList<String>())
  private val listeners = mutableSetOf<(EditorChange) -> Unit>()
  private val diagnosticsMap = mutableMapOf<String, List<EditorDiagnostic>>()
  private var editorConfig by mutableStateOf(EditorConfig())
  var focused by mutableStateOf(false)
    private set
  var activeFile by mutableStateOf<String?>(null)
    private set
  var readOnly by mutableStateOf(false)
  val value get() = activeFile?.let { documents[it]?.value }
  override val tabs get() =
    paths.map { path ->
      val doc = documents.getValue(path)
      val file = doc.file
      val diags = diagnosticsMap[path].orEmpty()
      val summary =
        EditorDiagnosticsSummary(
          errors = diags.count { it.severity == EditorDiagnosticSeverity.Error },
          warnings = diags.count { it.severity == EditorDiagnosticSeverity.Warning },
        )
      EditorTab(path, path.substringAfterLast('/'), path == activeFile, file.isDirty, file.isPreview, doc.isDiff, summary)
    }

  override fun mount(config: EditorConfig) {
    updateConfig(config)
  }

  override fun openFile(file: EditorFile) {
    require(file.path.isNotBlank())
    val existing = documents[file.path]
    if (existing == null) {
      if (file.isPreview) tabs.firstOrNull { it.isPreview && !it.isDirty }?.let { closeFile(it.path) }
      documents[file.path] = Document(file, TextFieldValue(file.content))
      paths = paths + file.path
    } else if (!file.isPreview && existing.file.isPreview) {
      documents[file.path] = existing.copy(file = existing.file.copy(isPreview = false))
    }
    activeFile = file.path
  }

  override fun closeFile(path: String) {
    val index = paths.indexOf(path)
    if (index < 0) return
    documents.remove(path)
    diagnosticsMap.remove(path)
    paths = paths - path
    if (activeFile == path) activeFile = paths.getOrNull(index) ?: paths.lastOrNull()
  }

  override fun setActiveTab(path: String) {
    require(path in documents)
    activeFile = path
  }

  override fun pinTab(path: String) {
    val doc = documents[path] ?: return
    if (doc.file.isPreview) {
      documents[path] = doc.copy(file = doc.file.copy(isPreview = false))
    }
  }

  override fun getContent(path: String?): String? {
    val target = path ?: activeFile ?: return null
    return documents[target]?.value?.text
  }

  override fun setContent(
    path: String,
    content: String,
  ) {
    val doc = documents.getValue(path)
    update(path, doc.value.copy(text = content), silent = false)
  }

  override fun setContentSilent(
    path: String,
    content: String,
  ) {
    val doc = documents.getValue(path)
    val clampedStart =
      doc.value.selection.start
        .coerceIn(0, content.length)
    val clampedEnd =
      doc.value.selection.end
        .coerceIn(0, content.length)
    val nextValue = doc.value.copy(text = content, selection = TextRange(clampedStart, clampedEnd))
    update(path, nextValue, silent = true)
  }

  override fun onChange(listener: (EditorChange) -> Unit): () -> Unit {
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
    if (!silent && (readOnly || editorConfig.readOnly)) {
      return
    }
    val version = doc.version + 1
    val updatedFile =
      if (silent) {
        doc.file.copy(content = value.text)
      } else {
        doc.file.copy(content = value.text, isPreview = false, isDirty = true)
      }
    documents[path] = doc.copy(file = updatedFile, value = value, version = version)
    if (!silent) listeners.toList().forEach { it(EditorChange(path, value.text, version)) }
  }

  override fun markSaved(path: String) {
    val doc = documents.getValue(path)
    documents[path] = doc.copy(file = doc.file.copy(isDirty = false))
  }

  override fun getCursorPosition(): EditorPosition? = cursor()

  override fun setCursorPosition(position: EditorPosition) = moveCursor(position)

  override fun focus() {
    focused = true
  }

  override fun updateConfig(config: EditorConfig) {
    this.editorConfig = config
    this.readOnly = config.readOnly
  }

  override fun getConfig(): EditorConfig = editorConfig

  override fun openDiff(diff: DiffFile) {
    require(diff.path.isNotBlank())
    val file = EditorFile(diff.path, diff.modified, diff.language, isPreview = true, isDirty = false)
    if (diff.path !in documents) {
      paths = paths + diff.path
    }
    documents[diff.path] = Document(file, TextFieldValue(diff.modified), isDiff = true)
    activeFile = diff.path
  }

  override fun closeDiff(path: String) {
    if (documents[path]?.isDiff == true) closeFile(path)
  }

  fun setDiagnostics(
    path: String,
    diagnostics: List<EditorDiagnostic>,
  ) {
    diagnosticsMap[path] = diagnostics.toList()
  }

  override fun getDiagnostics(path: String?): List<EditorDiagnostic> =
    if (path != null) diagnosticsMap[path].orEmpty() else diagnosticsMap.values.flatten()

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

  override fun dispose() {
    listeners.clear()
    documents.clear()
    diagnosticsMap.clear()
    activeFile = null
    paths = emptyList()
    focused = false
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
      textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = moleculeFont(FontRole.Mono)),
    )
  }
}
