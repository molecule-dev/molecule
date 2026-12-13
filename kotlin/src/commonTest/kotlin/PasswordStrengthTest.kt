package dev.molecule

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PasswordStrengthTest {
  @Test fun thresholdsUseLengthAndCharacterClasses() {
    assertEquals(0.0, scorePassword("").entropyBits)
    assertEquals(0, scorePassword("Q1!?X").score)
    assertEquals(1, scorePassword("vwxyzv").score)
    assertEquals(2, scorePassword("vwxzyzqw").score)
    assertEquals(3, scorePassword("vwxyzvwxzyzqw").score)
    val strong = scorePassword("Qv9!Xk8*Zm2?R")
    assertEquals(4, strong.score)
    assertEquals(PasswordChecklist(true, true, true, true, true, true), strong.checklist)
  }

  @Test fun commonFragmentsCapEvenLongMixedPasswords() {
    assertEquals(0, scorePassword("PassWord").score)
    val result = scorePassword("Qv9!Xk8*Zm2?RWorD")
    assertEquals(1, result.score)
    assertFalse(result.checklist.noCommon)
    assertTrue(result.entropyBits >= 80)
  }
}
