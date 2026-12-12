package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DragDropTest {
  @Test fun droppingMatchesAcceptedSourcesAndCarriesCurrentDataOnlyOnce() {
    val end = mutableListOf<DragEventData>()
    val over = mutableListOf<String?>()
    val dropped = mutableListOf<Pair<String, Any?>>()
    val owner = DragContext(DragCallbacks(over = { over.add(it.overId) }, end = { end.add(it) }))
    val a = owner.createDraggable("a", "old")
    val other = owner.createDraggable("b")
    val zone = owner.createDroppable("inbox", setOf("a")) { data, id -> dropped.add(id to data) }
    assertTrue(other.begin())
    owner.move("inbox")
    assertFalse(zone.over)
    owner.finish()
    assertTrue(a.begin())
    assertFalse(other.begin())
    owner.move("inbox")
    owner.move("inbox")
    assertTrue(zone.over)
    a.data = "new"
    owner.finish()
    owner.finish()
    assertEquals(listOf("a" to "new"), dropped.toList())
    assertEquals(listOf("inbox"), over.toList())
    assertEquals("new", end.last().data)
    assertFalse(a.dragging)
    assertFalse(zone.over)
    a.begin()
    owner.move("inbox")
    a.disable(true)
    assertEquals(DragReason.Cancel, end.last().reason)
    assertFalse(a.begin())
    a.disable(false)
    a.begin()
    owner.move("inbox")
    a.close()
    assertEquals(DragReason.Unmount, end.last().reason)
    assertEquals(1, dropped.size)
    val replacement = owner.createDraggable("a")
    a.close()
    assertTrue(replacement.begin())
    zone.close()
    owner.move("inbox")
    owner.finish()
    assertEquals(null, end.last().overId)
    owner.close()
    assertFalse(replacement.begin())
  }

  @Test fun sortablePreservesLatestValuesAcrossExternalChangesAndCancelsRemoval() {
    val original = listOf("a", "b", "c").map { ReorderableItem(it, it) }
    var seen = emptyList<ReorderableItem<String>>()
    val list = DragContext().createSortable(original) { seen = it }
    assertTrue(list.begin("a"))
    list.replace(original.map { it.copy(data = it.id.uppercase()) })
    assertTrue(list.drop("c"))
    assertEquals(listOf("B", "C", "A"), seen.map { it.data })
    list.begin("a")
    list.replace(original.drop(1))
    assertEquals(null, list.activeId)
    assertFalse(list.drop("b"))
    list.disable(true)
    assertFalse(list.begin("c"))
    list.disable(false)
    assertFailsWith<IllegalArgumentException> { list.replace(original + original) }
    list.close()
    assertFalse(list.begin("b"))
  }
}
