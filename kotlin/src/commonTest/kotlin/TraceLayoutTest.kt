package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals

class TraceLayoutTest {
  @Test fun missingParentsSubtreesAndCyclesPreserveBoundedTraceGeometry() {
    val root = TraceSpan("a", "parent", 1.0, 10.0)
    val child = TraceSpan("b", "child", 5.0, 4.0, "a")
    val orphan = TraceSpan("c", "orphan", 12.0, -2.0, "missing")
    val spans = listOf(child, orphan, root)
    val layout = layoutSpans(spans)
    assertEquals(listOf(root, child, orphan), layout.rows.map { it.span })
    assertEquals(listOf(0, 1, 0), layout.rows.map { it.depth })
    assertEquals(4.0 / 11, layout.rows[1].startFraction)
    assertEquals(0.0, layout.rows.last().widthFraction)
    assertEquals(1.0, layoutSpans(spans, "b").rows.single().widthFraction)
    assertEquals(1.0, layoutSpans(spans, "c").duration)
    assertEquals(2, layoutSpans(listOf(root.copy(parentId = "b"), child), "a").rows.size)
  }
}
