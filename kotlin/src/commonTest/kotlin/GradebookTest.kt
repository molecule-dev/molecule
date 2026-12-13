package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals

class GradebookTest {
  @Test fun gradeBoundariesAndFixedRoundingMatchTheDisplayedScale() {
    val grade = Grade("a", "Writing", 9.0, maxPoints = 12.0)
    assertEquals("9 / 12", grade.numeric(GpaScale.Four))
    assertEquals("75%", grade.numeric(GpaScale.Percentage))
    assertEquals(100.0, grade.copy(score = 15.0).percentage())
    assertEquals(0.0, grade.copy(score = Double.POSITIVE_INFINITY).percentage())
    assertEquals(0.0, grade.copy(score = -1.0).percentage())
    assertEquals("9%", grade.copy(maxPoints = 0.0).numeric(GpaScale.Percentage))
    assertEquals("0.00", formatGpa(Double.NaN, GpaScale.Five))
    assertEquals("3.13", formatGpa(3.125, GpaScale.Four))
    assertEquals("3.00", formatGpa(3.0, GpaScale.Five))
    assertEquals("98%", formatGpa(97.5, GpaScale.Percentage))
  }
}
