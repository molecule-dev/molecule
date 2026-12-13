package dev.molecule

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

data class TreeNode<T>(
  val id: String,
  val label: String,
  val children: List<TreeNode<T>> = emptyList(),
  val data: T? = null,
  val icon: String? = null,
  val expanded: Boolean = false,
  val selected: Boolean = false,
  val checked: Boolean = false,
  val disabled: Boolean = false,
)

enum class DropPosition { Before, After, Inside }

data class TreeOptions<T>(
  val data: List<TreeNode<T>>,
  val onSelect: (TreeNode<T>) -> Unit = {},
  val onExpand: (TreeNode<T>) -> Unit = {},
  val multiSelect: Boolean = false,
  val draggable: Boolean = false,
  val onDrop: (TreeNode<T>, TreeNode<T>, DropPosition) -> Unit = { _, _, _ -> },
  val showCheckboxes: Boolean = false,
)

interface TreeInstance<T> {
  var data: List<TreeNode<T>>

  fun expandNode(id: String)

  fun collapseNode(id: String)

  fun expandAll()

  fun collapseAll()

  fun selectNode(id: String)

  val selectedNodes: List<TreeNode<T>>

  fun toggleChecked(id: String)

  val checkedNodes: List<TreeNode<T>>

  fun moveNode(
    sourceId: String,
    targetId: String,
    position: DropPosition,
  ): Boolean

  fun destroy()
}

interface TreeViewProvider {
  val name: String

  fun <T> createTree(options: TreeOptions<T>): TreeInstance<T>
}

val treeViewKey = Key<TreeViewProvider>("tree-view")

class DefaultTreeView(
  private val expandAll: Boolean = false,
) : TreeViewProvider {
  override val name = "default"

  override fun <T> createTree(options: TreeOptions<T>): TreeInstance<T> = Tree(options).also { if (expandAll) it.expandAll() }
}

private fun <T> List<TreeNode<T>>.walk(): Sequence<TreeNode<T>> =
  sequence {
    for (node in this@walk) {
      yield(node)
      yieldAll(node.children.walk())
    }
  }

private fun <T> List<TreeNode<T>>.rewrite(transform: (TreeNode<T>) -> TreeNode<T>): List<TreeNode<T>> =
  map { transform(it.copy(children = it.children.rewrite(transform))) }

private class Tree<T>(
  private val options: TreeOptions<T>,
) : TreeInstance<T> {
  private var roots by mutableStateOf(options.data.rewrite { it })
  override var data: List<TreeNode<T>>
    get() = roots.rewrite { it }
    set(value) {
      roots = value.rewrite { it }
    }
  override val selectedNodes get() = data.walk().filter { it.selected }.toList()
  override val checkedNodes get() = data.walk().filter { it.checked }.toList()

  private fun expand(
    id: String,
    expanded: Boolean,
  ) {
    roots = roots.rewrite { if (it.id == id) it.copy(expanded = expanded) else it }
    data.walk().find { it.id == id }?.let(options.onExpand)
  }

  override fun expandNode(id: String) = expand(id, true)

  override fun collapseNode(id: String) = expand(id, false)

  override fun expandAll() {
    roots = roots.rewrite { it.copy(expanded = true) }
  }

  override fun collapseAll() {
    roots = roots.rewrite { it.copy(expanded = false) }
  }

  override fun selectNode(id: String) {
    roots = roots.rewrite { it.copy(selected = (it.selected && options.multiSelect) || (it.id == id && !it.disabled)) }
    data.walk().find { it.id == id && !it.disabled }?.let(options.onSelect)
  }

  override fun toggleChecked(id: String) {
    if (options.showCheckboxes) roots = roots.rewrite { if (it.id == id && !it.disabled) it.copy(checked = !it.checked) else it }
  }

  override fun moveNode(
    sourceId: String,
    targetId: String,
    position: DropPosition,
  ): Boolean {
    if (!options.draggable || sourceId == targetId) return false
    val source = roots.walk().find { it.id == sourceId } ?: return false
    val target = roots.walk().find { it.id == targetId } ?: return false
    if (source.children.walk().any { it === target }) return false

    fun move(nodes: List<TreeNode<T>>): List<TreeNode<T>> =
      buildList {
        for (node in nodes) {
          if (node === source) continue
          if (node === target && position == DropPosition.Before) add(source)
          val children = move(node.children)
          add(node.copy(children = if (node === target && position == DropPosition.Inside) children + source else children))
          if (node === target && position == DropPosition.After) add(source)
        }
      }
    roots = move(roots)
    options.onDrop(source, target, position)
    return true
  }

  override fun destroy() {
    roots = emptyList()
  }
}
