package dev.molecule

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics

data class KanbanCard<T>(
  val id: String,
  val data: T,
)

data class KanbanColumn<T>(
  val id: String,
  val title: String,
  val cards: List<KanbanCard<T>> = emptyList(),
  val limit: Int? = null,
  val tone: Tone? = null,
)

data class KanbanState<T>(
  val columns: List<KanbanColumn<T>>,
  val activeCardId: String? = null,
  val activeColumnId: String? = null,
)

data class CardLocation<T>(
  val card: KanbanCard<T>,
  val columnId: String,
)

data class CardMove(
  val cardId: String,
  val fromColumnId: String,
  val toColumnId: String,
  val position: Int,
)

data class KanbanOptions<T>(
  val columns: List<KanbanColumn<T>>,
  val onCardMove: (CardMove) -> Unit,
  val onColumnReorder: (List<String>) -> Unit = {},
  val copyData: (T) -> T = { it },
)

interface KanbanProvider {
  fun <T> createBoard(options: KanbanOptions<T>): KanbanBoard<T>
}

val kanbanKey = Key<KanbanProvider>("kanban")

object DefaultKanban : KanbanProvider {
  override fun <T> createBoard(options: KanbanOptions<T>) = KanbanBoard(options)
}

class KanbanBoard<T>(
  private val options: KanbanOptions<T>,
) {
  private val subscribers = mutableSetOf<(KanbanState<T>) -> Unit>()
  private var destroyed = false
  private var boardState by mutableStateOf(KanbanState(options.columns.map { it.copy(cards = it.cards.toList()) }))

  private fun snapshot(item: KanbanCard<T>) = item.copy(data = options.copyData(item.data))

  fun getColumns() = boardState.columns.map { col -> col.copy(cards = col.cards.map { snapshot(it) }) }

  fun getState() = boardState.copy(columns = getColumns())

  fun getColumn(id: String) = getColumns().firstOrNull { it.id == id }

  fun findCard(id: String): CardLocation<T>? {
    for (col in boardState.columns) {
      val card = col.cards.firstOrNull { it.id == id } ?: continue
      return CardLocation(snapshot(card), col.id)
    }
    return null
  }

  private fun publish(
    next: KanbanState<T>,
    callback: () -> Unit = {},
  ) {
    if (destroyed)return
    boardState = next
    callback()
    subscribers.toList().forEach { it(getState()) }
  }

  private fun <E> List<E>.insertAt(
    position: Int?,
    value: E,
  ): List<E> {
    val index =
      when {
        position == null -> size
        position < 0 -> maxOf(0, size + position)
        else -> minOf(size, position)
      }
    return toMutableList().apply { add(index, value) }
  }

  fun addCard(
    columnId: String,
    card: KanbanCard<T>,
    position: Int? = null,
  ) {
    if (destroyed || boardState.columns.none { it.id == columnId })return
    publish(
      boardState.copy(
        columns =
          boardState.columns.map {
            if (it.id ==
              columnId
            ) {
              it.copy(cards = it.cards.insertAt(position, card))
            } else {
              it
            }
          },
      ),
    )
  }

  fun removeCard(id: String) {
    if (destroyed || findCard(id) == null)return
    publish(boardState.copy(columns = boardState.columns.map { col -> col.copy(cards = col.cards.filterNot { it.id == id }) }))
  }

  fun moveCard(
    id: String,
    toColumnId: String,
    position: Int,
  ) {
    if (destroyed || boardState.columns.none { it.id == toColumnId })return
    val source = boardState.columns.firstOrNull { col -> col.cards.any { it.id == id } } ?: return
    val card = source.cards.first { it.id == id }
    val columns =
      boardState.columns.map { col ->
        val rest = col.cards.filterNot { it.id == id }
        col.copy(cards = if (col.id == toColumnId)rest.insertAt(position, card) else rest)
      }
    publish(boardState.copy(columns = columns)) { options.onCardMove(CardMove(id, source.id, toColumnId, position)) }
  }

  fun updateCard(
    id: String,
    data: T,
  ) {
    if (destroyed || findCard(id) == null)return
    val columns = boardState.columns.map { col -> col.copy(cards = col.cards.map { if (it.id == id)it.copy(data = data) else it }) }
    publish(boardState.copy(columns = columns))
  }

  fun addColumn(
    column: KanbanColumn<T>,
    position: Int? = null,
  ) {
    publish(boardState.copy(columns = boardState.columns.insertAt(position, column.copy(cards = column.cards.toList()))))
  }

  fun removeColumn(id: String) = publish(boardState.copy(columns = boardState.columns.filterNot { it.id == id }))

  fun reorderColumns(ids: List<String>) {
    val reordered = ids.mapNotNull { id -> boardState.columns.firstOrNull { it.id == id } }
    publish(boardState.copy(columns = reordered)) { options.onColumnReorder(ids.toList()) }
  }

  fun updateColumn(
    id: String,
    update: (KanbanColumn<T>) -> KanbanColumn<T>,
  ) {
    if (destroyed || boardState.columns.none { it.id == id })return
    val next = boardState.columns.map { col -> if (col.id != id)col else update(col).copy(id = col.id, cards = col.cards) }
    publish(boardState.copy(columns = next))
  }

  fun setActiveColumn(id: String?) = publish(boardState.copy(activeColumnId = id))

  fun setActiveCard(id: String?) = publish(boardState.copy(activeCardId = id))

  fun onUpdate(listener: (KanbanState<T>) -> Unit) {
    if (!destroyed)subscribers.add(listener)
  }

  fun offUpdate(listener: (KanbanState<T>) -> Unit) {
    subscribers.remove(listener)
  }

  fun destroy() {
    destroyed = true
    subscribers.clear()
    boardState = KanbanState(emptyList())
  }
}

@Composable
fun <T> MoleculeKanbanColumnHeader(
  column: KanbanColumn<T>,
  headerActions: (@Composable (KanbanColumn<T>) -> Unit)? = null,
) {
  val tokens = LocalTokens.current
  Row(
    Modifier.fillMaxWidth(),
    horizontalArrangement = Arrangement.spacedBy(tokens.gap),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Text(
      column.title,
      Modifier.weight(1f).semantics { heading() },
      style = MaterialTheme.typography.titleMedium,
      color = column.tone?.let { tokens.color(it.key) } ?: MaterialTheme.colorScheme.onSurface,
    )
    Text(column.cards.size.toString())
    headerActions?.invoke(column)
  }
}

@Composable
fun <T> MoleculeKanbanCard(
  card: KanbanCard<T>,
  title: (T) -> String,
  modifier: Modifier = Modifier,
  onClick: (() -> Unit)? = null,
  body: (@Composable (T) -> Unit)? = null,
  cardFooter: (@Composable (T) -> Unit)? = null,
) {
  val clickableModifier = if (onClick == null) modifier else modifier.clickable { onClick() }
  Box(clickableModifier.fillMaxWidth()) {
    MoleculeCard {
      Text(title(card.data), Modifier.fillMaxWidth(), style = MaterialTheme.typography.titleMedium)
      body?.invoke(card.data)
      cardFooter?.invoke(card.data)
    }
  }
}

@Composable
fun <T> MoleculeKanbanBoard(
  columns: List<KanbanColumn<T>>,
  title: (T) -> String,
  modifier: Modifier = Modifier,
  onCardClick: ((KanbanCard<T>, KanbanColumn<T>) -> Unit)? = null,
  headerActions: (@Composable (KanbanColumn<T>) -> Unit)? = null,
  footer: (@Composable (KanbanColumn<T>) -> Unit)? = null,
  body: (@Composable (T) -> Unit)? = null,
  cardFooter: (@Composable (T) -> Unit)? = null,
) {
  val tokens = LocalTokens.current
  val gap = tokens.gap
  Row(modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(gap)) {
    columns.forEach { col ->
      key(col.id) {
        Column(
          Modifier
            .width(tokens.width * 0.7f)
            .heightIn(min = tokens.control * 3)
            .background(MaterialTheme.colorScheme.surfaceVariant, MaterialTheme.shapes.medium)
            .padding(gap),
          verticalArrangement = Arrangement.spacedBy(gap),
        ) {
          MoleculeKanbanColumnHeader(col, headerActions)
          col.cards.forEach { card ->
            key(card.id) {
              MoleculeKanbanCard(
                card = card,
                title = title,
                onClick = onCardClick?.let { cb -> { cb(card, col) } },
                body = body,
                cardFooter = cardFooter,
              )
            }
          }
          footer?.invoke(col)
        }
      }
    }
  }
}

@Composable
fun <T> MoleculeKanbanBoard(
  board: KanbanBoard<T>,
  title: (T) -> String,
  onCardClick: ((KanbanCard<T>, KanbanColumn<T>) -> Unit)? = null,
  headerActions: (@Composable (KanbanColumn<T>) -> Unit)? = null,
  footer: (@Composable (KanbanColumn<T>) -> Unit)? = null,
  body: (@Composable (T) -> Unit)? = null,
  cardFooter: (@Composable (T) -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  val boardState = board.getState()
  val bounds = remember(board) { mutableMapOf<String, Rect>() }
  val tokens = LocalTokens.current
  val currentColumns by rememberUpdatedState(boardState.columns)
  val gap = tokens.gap

  fun move(
    cardId: String,
    destination: String,
  ): Boolean {
    val target = board.getColumn(destination) ?: return false
    if (target.limit != null && target.cards.size >= target.limit)return false
    board.moveCard(cardId, destination, target.cards.size)
    return true
  }

  fun finish() {
    board.setActiveCard(null)
    board.setActiveColumn(null)
  }
  Row(modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(gap)) {
    boardState.columns.forEach { col ->
      key(col.id) {
        val targeted = boardState.activeColumnId == col.id
        val surface = if (targeted)MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceVariant
        Column(
          Modifier
            .width(tokens.width * 0.7f)
            .heightIn(min = tokens.control * 3)
            .onGloballyPositioned { bounds[col.id] = it.boundsInRoot() }
            .background(surface, MaterialTheme.shapes.medium)
            .padding(gap),
          verticalArrangement = Arrangement.spacedBy(gap),
        ) {
          Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap), verticalAlignment = Alignment.CenterVertically) {
            Text(
              col.title,
              Modifier.weight(1f).semantics { heading() },
              style = MaterialTheme.typography.titleMedium,
              color = col.tone?.let { tokens.color(it.key) } ?: MaterialTheme.colorScheme.onSurface,
            )
            Text(col.cards.size.toString())
            headerActions?.invoke(col)
          }
          col.cards.forEach { card ->
            key(card.id) {
              val actions =
                boardState.columns.filter { it.id != col.id && (it.limit == null || it.cards.size < it.limit) }.map { target ->
                  val label = t("kanban.moveTo", "Move to {{title}}", mapOf("title" to target.title))
                  CustomAccessibilityAction(label) { move(card.id, target.id) }
                }
              val click = if (onCardClick == null)Modifier else Modifier.clickable { onCardClick(card, col) }
              var origin by remember { mutableStateOf(Offset.Zero) }
              Box(
                Modifier
                  .fillMaxWidth()
                  .onGloballyPositioned { origin = it.boundsInRoot().topLeft }
                  .then(click)
                  .semantics(mergeDescendants = true) { customActions = actions }
                  .pointerInput(board, card.id, col.id) {
                    var pointer = Offset.Zero
                    detectDragGesturesAfterLongPress(
                      onDragStart = {
                        pointer = origin + it
                        board.setActiveCard(card.id)
                      },
                      onDragCancel = { finish() },
                      onDragEnd = {
                        val target = board.getState().activeColumnId
                        try {
                          if (target != null && target != col.id)move(card.id, target)
                        } finally {
                          finish()
                        }
                      },
                      onDrag = { change, delta ->
                        change.consume()
                        pointer += delta
                        val target = currentColumns.firstOrNull { bounds[it.id]?.contains(pointer) == true }
                        if (board.getState().activeColumnId != target?.id)board.setActiveColumn(target?.id)
                      },
                    )
                  },
              ) {
                MoleculeCard {
                  Text(title(card.data), Modifier.fillMaxWidth(), style = MaterialTheme.typography.titleMedium)
                  body?.invoke(card.data)
                  cardFooter?.invoke(card.data)
                }
              }
            }
          }
          footer?.invoke(col)
        }
      }
    }
  }
}
