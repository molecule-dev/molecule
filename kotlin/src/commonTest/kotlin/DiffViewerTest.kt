package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals

class DiffViewerTest {
  @Test fun repeatedLinesTiesAndLongRowsReconstructBothInputs() {
    val diff = diffLines("a\nb", "b\na")
    assertEquals(listOf(ChangeKind.Removed, ChangeKind.Context, ChangeKind.Added), diff.map { it.kind })
    val before = (0..60).joinToString("\n") { (it % 7).toString() } + "\n"
    val after = "start\n" + before.replace("4\n", "") + "end\n"
    val lines = diffLines(before, after)
    assertEquals(before, lines.filter { it.kind != ChangeKind.Added }.joinToString("\n") { it.text })
    assertEquals(after, lines.filter { it.kind != ChangeKind.Removed }.joinToString("\n") { it.text })
    assertEquals(listOf(DiffLine(ChangeKind.Context, "")), diffLines("", ""))
  }
}
