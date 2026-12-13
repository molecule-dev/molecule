package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals

class MarginNotesTest {
  @Test fun repeatedAdjacentContentSharesItsFirstAnchorAndOverlapsNeverChain() {
    val notes =
      listOf(
        MarginNote("a", "ref", "Note"),
        MarginNote("b", "ref", " Note "),
        MarginNote("c", "glossary", "Note"),
        MarginNote("d", "ref", "Other"),
      )
    val blocks =
      listOf(
        MarginBlock("first", listOf("a", "a", "unknown")) {},
        MarginBlock("next", listOf("b", "c")) {},
        MarginBlock("third", listOf("c", "d")) {},
        MarginBlock("last", listOf("a")) {},
      )
    val rows = marginRows(blocks, notes)
    assertEquals(listOf(2, 1, 1), rows.map { it.blocks.size })
    assertEquals(
      listOf("a", "c"),
      rows
        .first()
        .blocks
        .last()
        .noteIds,
    )
    assertEquals(listOf("c", "d"), rows[1].noteIds)
    assertEquals(listOf("a", "c", "d"), rows.flatMap { it.notes }.map { it.id })
    assertEquals(listOf("a", "a", "unknown"), blocks.first().noteIds)
  }
}
