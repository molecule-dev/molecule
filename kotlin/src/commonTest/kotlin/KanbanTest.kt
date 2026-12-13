package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class KanbanTest {
  @Test fun boardEmitsCommittedMovesReordersAndCleansUp() {
    val registry = Registry()
    registry.bond(kanbanKey, DefaultKanban)
    val moves = mutableListOf<CardMove>()
    val changes = mutableListOf<KanbanState<String>>()
    var order = emptyList<String>()
    val board =
      registry.getProvider(kanbanKey).createBoard(
        KanbanOptions<String>(listOf(KanbanColumn("A", "Todo")), { moves.add(it) }, { order = it }),
      )
    val handler: (KanbanState<String>) -> Unit = { changes.add(it) }
    board.onUpdate(handler)
    board.onUpdate(handler)
    board.addCard("A", KanbanCard("one", "Draft"))
    board.addCard("A", KanbanCard("two", "Track"), 0)
    assertEquals(
      listOf("two", "one"),
      changes
        .last()
        .columns
        .first()
        .cards
        .map { it.id },
    )
    board.updateCard("one", "Publish")
    assertEquals(
      "Draft",
      changes
        .first()
        .columns
        .first()
        .cards
        .first()
        .data,
    )
    board.addColumn(KanbanColumn("B", "Done"), 0)
    board.moveCard("one", "B", 0)
    assertEquals(CardMove("one", "A", "B", 0), moves.single())
    assertEquals("Publish", board.findCard("one")?.card?.data)
    board.reorderColumns(listOf("A", "B"))
    assertEquals(order, board.getColumns().map { it.id })
    board.updateColumn("A") { it.copy(title = "Pending", limit = 4, tone = Tone.Info) }
    assertEquals(4, board.getColumn("A")?.limit)
    board.setActiveCard("two")
    board.setActiveColumn("A")
    assertEquals("two", board.getState().activeCardId)
    assertEquals("A", board.getState().activeColumnId)
    assertEquals(9, changes.size)
    board.moveCard("unknown", "B", 0)
    board.moveCard("two", "unknown", 0)
    board.offUpdate(handler)
    board.removeCard("two")
    board.removeColumn("B")
    assertNull(board.findCard("one"))
    assertTrue(board.getColumn("A")!!.cards.isEmpty())
    assertEquals(9, changes.size)
    board.destroy()
    board.addColumn(KanbanColumn("C", "Later"))
    assertTrue(board.getColumns().isEmpty())
    assertNull(board.getState().activeColumnId)
  }

  @Test fun copyPolicyProtectsEveryMutableSnapshot() {
    val card = KanbanCard("A", mutableListOf("first"))
    val board =
      DefaultKanban.createBoard(
        KanbanOptions(listOf(KanbanColumn("B", "Board", listOf(card))), {
        }, copyData = { it.toMutableList() }),
      )
    board
      .findCard("A")!!
      .card.data
      .clear()
    board
      .getColumn("B")!!
      .cards
      .first()
      .data
      .clear()
    board
      .getState()
      .columns
      .first()
      .cards
      .first()
      .data
      .clear()
    assertEquals(
      listOf("first"),
      board
        .getColumns()
        .first()
        .cards
        .first()
        .data
        .toList(),
    )
  }
}
