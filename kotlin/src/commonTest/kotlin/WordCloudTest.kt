package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class WordCloudTest {
  @Test fun spiralPackingOrdersByValueFitsBoundsRotatesAndSkipsOversizedWords() {
    val words = listOf("Cat", "Dog", "Fox", "Pig", "Owl", "Hen").mapIndexed { i, word -> CloudWord(word, i.toDouble()) }
    val packed = packWords(words, CloudOptions(mixed = true))
    assertEquals(words.reversed(), packed.map { it.word })
    assertEquals(90, packed[3].rotation)
    assertEquals(200.0, packed.first().x)
    assertEquals(150.0, packed.first().y)
    assertEquals(64.0, packed.first().fontSize)
    assertEquals(12.0, packed.last().fontSize)
    for ((i, word) in packed.withIndex()) {
      val box = word.bounds
      assertTrue(box.x >= 0 && box.y >= 0 && box.x + box.width <= 400 && box.y + box.height <= 300)
      assertTrue(packed.drop(i + 1).none { it.bounds.overlaps(box) })
    }
    assertEquals(38.0, packWords(words.take(1)).single().fontSize)
    assertTrue(packWords(listOf(CloudWord("W".repeat(150), 1.0))).isEmpty())
  }
}
