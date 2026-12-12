package dev.molecule

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.input.key.Key as ComposeKey

data class CommandItem(
  val id: String,
  val label: String,
  val keywords: List<String> = emptyList(),
  val shortcut: String? = null,
  val icon: (@Composable () -> Unit)? = null,
  val disabled: Boolean = false,
  val priority: Int = 0,
  val onSelect: () -> String?,
)

data class CommandGroup(
  val id: String,
  val label: String,
  val commands: List<CommandItem>,
  val priority: Int = 0,
)

data class CommandPage(
  val id: String,
  val label: String,
  val groups: List<CommandGroup>,
  val placeholder: String? = null,
)

data class CommandOptions(
  val groups: List<CommandGroup>,
  val pages: List<CommandPage> = emptyList(),
  val placeholder: String? = null,
  val loop: Boolean = true,
  val onOpen: () -> Unit = {},
  val onClose: () -> Unit = {},
  val onSearch: (String) -> Unit = {},
  val filter: ((String, CommandItem) -> Double)? = null,
)

private fun commandScore(
  query: String,
  target: String,
): Double {
  if (query.isEmpty()) return 1.0
  if (target.contains(query, true)) return 2.0 + query.length.toDouble() / target.length
  var index = 0
  for (ch in target) {
    if (ch.equals(query[index], true)) index++
    if (index == query.length) return 1.0
  }
  return 0.0
}

fun interface CommandPaletteProvider {
  fun createPalette(options: CommandOptions): CommandPalette
}

val commandPaletteKey = Key<CommandPaletteProvider>("command-palette")
val composeCommandPalette = CommandPaletteProvider { DefaultCommandPalette(it) }

interface CommandPalette {
  val isOpen: Boolean
  val query: String
  val pageStack: List<String>
  val currentPage: String
  val title: String?
  val placeholder: String?
  val loop: Boolean

  fun open()

  fun close()

  fun toggle()

  fun search(text: String)

  fun filteredGroups(): List<CommandGroup>

  fun pushPage(id: String)

  fun popPage(): Boolean

  fun setRootGroups(value: List<CommandGroup>)

  fun addGroup(group: CommandGroup)

  fun removeGroup(id: String)

  fun addCommand(
    groupId: String,
    item: CommandItem,
  )

  fun removeCommand(id: String)

  fun execute(id: String)

  fun destroy()
}

private class DefaultCommandPalette(
  private val options: CommandOptions,
) : CommandPalette {
  private var groups by mutableStateOf(options.groups.toList())
  private val pages = options.pages.associateBy { it.id }.toMutableMap()
  override var isOpen by mutableStateOf(false)
    private set
  override var query by mutableStateOf("")
    private set
  override var pageStack by mutableStateOf(listOf("root"))
    private set
  override val currentPage get() = pageStack.last()
  override val title get() = pages[currentPage]?.label
  override val placeholder get() = pages[currentPage]?.placeholder ?: options.placeholder
  override val loop get() = options.loop

  override fun open() {
    if (!isOpen) {
      isOpen = true
      query = ""
      options.onOpen()
    }
  }

  override fun close() {
    if (isOpen) {
      isOpen = false
      pageStack = listOf("root")
      query = ""
      options.onClose()
    }
  }

  override fun toggle() = if (isOpen) close() else open()

  override fun search(text: String) {
    query = text
    options.onSearch(text)
  }

  override fun filteredGroups(): List<CommandGroup> {
    val current = pages[currentPage]?.groups ?: groups
    return current.sortedByDescending { it.priority }.mapNotNull { group ->
      if (query.isEmpty()) return@mapNotNull group.copy(commands = group.commands.sortedByDescending { it.priority })
      val items =
        group.commands
          .map { item ->
            item to (options.filter?.invoke(query, item) ?: (item.keywords + item.label).maxOf { commandScore(query, it) })
          }.filter { it.second > 0 }
          .sortedByDescending { it.second }
          .map { it.first }
      if (items.isEmpty()) null else group.copy(commands = items)
    }
  }

  override fun pushPage(id: String) {
    if (id in pages) {
      pageStack = pageStack + id
      query = ""
    }
  }

  override fun popPage(): Boolean {
    if (pageStack.size == 1) return false
    pageStack = pageStack.dropLast(1)
    query = ""
    return true
  }

  override fun setRootGroups(value: List<CommandGroup>) {
    groups = value.toList()
  }

  override fun addGroup(group: CommandGroup) {
    if (groups.none { it.id == group.id }) {
      groups = groups + group
    } else {
      groups =
        groups.map {
          if (it.id != group.id) it else it.copy(commands = (it.commands + group.commands).distinctBy(CommandItem::id))
        }
    }
  }

  override fun removeGroup(id: String) {
    groups = groups.filterNot { it.id == id }
  }

  override fun addCommand(
    groupId: String,
    item: CommandItem,
  ) {
    groups = groups.map { if (it.id != groupId) it else it.copy(commands = it.commands + item) }
  }

  override fun removeCommand(id: String) {
    groups = groups.map { group -> group.copy(commands = group.commands.filterNot { it.id == id }) }
  }

  override fun execute(id: String) {
    val item = filteredGroups().flatMap { it.commands }.firstOrNull { it.id == id } ?: return
    if (!item.disabled) item.onSelect()?.let(::pushPage)
  }

  override fun destroy() {
    groups = emptyList()
    pages.clear()
    pageStack = listOf("root")
    query = ""
    isOpen = false
  }
}

@Composable
fun MoleculeCommandPalette(palette: CommandPalette) {
  if (!palette.isOpen) return
  val groups = palette.filteredGroups()
  val enabled = groups.flatMap { it.commands }.filterNot { it.disabled }
  val focus = remember { FocusRequester() }
  val list = rememberLazyListState()
  var cursor by remember(enabled.map { it.id }, palette.query, palette.currentPage) { mutableStateOf(0) }
  val active = enabled.getOrNull(cursor)?.id

  fun move(step: Int) {
    if (enabled.isEmpty()) return
    cursor = if (palette.loop) (cursor + step).mod(enabled.size) else (cursor + step).coerceIn(enabled.indices)
  }

  fun back() {
    if (!palette.popPage()) palette.close()
  }
  AlertDialog(onDismissRequest = palette::close, title = { Text(palette.title ?: t("commandPalette.title", "Commands")) }, confirmButton = {
    TextButton(::back) {
      Text(
        if (palette.currentPage ==
          "root"
        ) {
          t("common.close", "Close")
        } else {
          t("common.back", "Back")
        },
      )
    }
  }, text = {
    Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
      OutlinedTextField(
        palette.query,
        palette::search,
        Modifier.fillMaxWidth().focusRequester(focus).onPreviewKeyEvent { event ->
          if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
          when (event.key) {
            ComposeKey.DirectionDown -> move(1)
            ComposeKey.DirectionUp -> move(-1)
            ComposeKey.Escape -> back()
            ComposeKey.Enter -> active?.let(palette::execute)
            else -> return@onPreviewKeyEvent false
          }
          true
        },
        singleLine = true,
        label = { Text(palette.placeholder ?: t("commandPalette.search", "Search commands")) },
      )
      LazyColumn(Modifier.heightIn(max = LocalTokens.current.width), state = list) {
        groups.forEach { group ->
          item { Text(group.label, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall) }
          items(group.commands) { command ->
            TextButton({
              palette.execute(command.id)
            }, Modifier.fillMaxWidth().semantics { selected = active == command.id }, enabled = !command.disabled) {
              Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
                command.icon?.invoke()
                Text(command.label, Modifier.weight(1f))
                command.shortcut?.let { Text(it) }
              }
            }
          }
        }
      }
      LaunchedEffect(focus) { focus.requestFocus() }
      LaunchedEffect(active, palette.currentPage) {
        var index = 0
        for (group in groups) {
          val offset = group.commands.indexOfFirst { it.id == active }
          if (offset >= 0) {
            list.scrollToItem(index + 1 + offset)
            break
          }
          index += 1 + group.commands.size
        }
      }
    }
  })
}
