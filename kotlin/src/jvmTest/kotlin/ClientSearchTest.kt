package dev.molecule

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertSame
import kotlin.test.assertTrue

class ClientSearchTest {
  private data class Note(
    val id: String,
    val title: String,
    val tags: List<String>,
  )

  private val notes =
    listOf(
      Note("1", "Blue sky", listOf("new release", "One")),
      Note("2", "Blue sky clouds", listOf("Two")),
      Note("3", "Bright blue", listOf("One")),
    )
  private val options =
    SearchOptions<Note>({ it.id }, setOf("title"), { doc, key ->
      if (key ==
        "title"
      ) {
        listOf(doc.title)
      } else {
        doc.tags
      }
    }, setOf("tags"))

  @Test fun queriesRoundTripAndConstrainPhrasesFiltersAndNegation() {
    val q = SearchQuery.parse("""test "blue sky" -"dark cloud" tags:"new release",two -tags:old*""")
    assertEquals(listOf("blue sky"), q.phrases)
    assertEquals(listOf("dark cloud"), q.exclude)
    assertEquals(listOf("new release", "two"), q.filters.first().values)
    assertTrue(q.filters.last().negate)
    assertEquals(q, SearchQuery.parse(q.format()))
    assertEquals("url:xyz", SearchQuery.parse("url:xyz", setOf("tags")).text)
    val index = LocalSearch.createIndex(notes, options)
    assertEquals(listOf("1"), index.search(""""blue sky" tags:ON*,two -clou""").map { it.id })
    assertEquals(listOf("2"), index.search("-tags:ONE").map { it.id })
    assertEquals(listOf("1"), index.search("""tags:"new release"""").map { it.id })
    assertEquals(3, index.search("-ky").size)
  }

  @Test fun highlightingPreservesUnicodeCaseAndLongestPrefix() {
    val segments = highlightMatches("Uncool, COOL! Étoile", listOf("co", "Cool", "éto"))
    assertEquals("Uncool, COOL! Étoile", segments.joinToString("") { it.text })
    assertEquals(listOf("COOL", "Éto"), segments.filter { it.hit }.map { it.text })
    assertEquals(listOf(SearchSegment("", false)), highlightMatches("", emptyList()))
  }

  @Test fun bondedIndexTracksMutationsFuzzyMatchesAndLimits() {
    val registry = Registry()
    registry.bond(clientSearchKey, LocalSearch)
    val index = registry.getProvider(clientSearchKey).createIndex(notes, options)
    assertEquals(listOf("bright"), index.suggest("Bri"))
    assertSame(notes.last(), index.search("brigt").single().doc)
    assertEquals(2, index.search("blu sky").size)
    assertEquals(setOf("title"), index.search(SearchQuery("blue", limit = 1)).single().fields)
    assertFailsWith<IllegalArgumentException> { index.add(notes.first()) }
    index.replace(notes.first().copy(title = "Amber"))
    assertEquals("1", index.search("amb").single().id)
    index.remove("1")
    assertTrue(index.search("amb").isEmpty())
    assertEquals(2, index.size)
  }
}
