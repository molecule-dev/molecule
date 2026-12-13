package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class MarkdownTest {
  @Test fun headingsAndFencedBlocksStayInSyncWithTheDocument() {
    val input = "# **Café**_Menu!\n## Café Menu\n### Café Menu-2\n# !!\n```\n# literal\n```\n- first\n- second"
    val doc = ComposeMarkdown.render(input)
    assertEquals(listOf("café-menu", "café-menu-2", "café-menu-2-2", "section"), doc.toc.map { it.id })
    assertEquals(listOf(1, 2, 3, 1), doc.toc.map { it.level })
    assertTrue(doc.html.contains("<pre><code># literal</code></pre>"))
    assertTrue(doc.html.endsWith("<ul><li>first</li><li>second</li></ul>"))
    assertEquals(doc.toc.map { it.id }, doc.blocks.mapNotNull { it.id })
  }

  @Test fun markdownLinksAndAttributesAreEscapedAndRendererOwnedNamesAreRejected() {
    val options = MarkdownOptions(elementAttributes = mapOf("a" to mapOf("title" to "a&\"b")), newWindow = true, breaks = true)
    val doc = ComposeMarkdown.render("[ok](https://example.org)\n[x](data:text/html,test) <b>raw</b>", options)
    assertTrue(doc.html.contains("href=\"https://example.org\""))
    assertTrue(doc.html.contains("title=\"a&amp;&quot;b\""))
    assertTrue(doc.html.contains("noopener noreferrer"))
    assertTrue(doc.html.contains("<br>x &lt;b&gt;raw&lt;/b&gt;"))
    assertFalse(doc.html.contains("data:"))
    for (name in listOf("OnClick", "src", "href", "iD", "a=b", "a b", "a/b", "")) {
      assertFailsWith<IllegalArgumentException> { checkElementAttributes(mapOf("p" to mapOf(name to "x"))) }
    }
    assertFailsWith<IllegalArgumentException> { checkElementAttributes(mapOf("unknown" to emptyMap())) }
    assertTrue(isRefusedMarkdownUrl("JaVa\tScRipt:bad", false))
    assertTrue(isRefusedMarkdownUrl("vbscript:bad", false))
    assertTrue(isSafeMarkdownUrl("../docs"))
    assertTrue(isSafeMarkdownUrl("mailto:a@example.org"))
    assertFalse(isSafeMarkdownUrl("file:///sample"))
    assertEquals(1, inlineMarkdown("[one](https://example.org) [two](data:abc)").getLinkAnnotations(0, 7).size)
  }
}
