package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class PasswordGeneratorTest {
  @Test fun secureGeneratedOutputRespectsBoundariesFiltersAndFallback() {
    val digits = PasswordCharset(false, false, true, false, true, true)
    assertEquals("23456789", digits.pool())
    assertEquals("abcdefghijkmnpqrstuvwxyz23456789", digits.copy(digits = false).pool())
    assertEquals(8, generatePassword(-1).length)
    val samples = List(12) { generatePassword(500, digits) }
    assertTrue(samples.all { value -> value.length == 64 && value.all { it in digits.pool() } })
    assertTrue(samples.distinct().size > 1)
  }
}
