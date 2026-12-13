package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals

class MoneyTest {
  @Test fun localizedPricesFollowCurrencyMinorUnitsAndCompactPrecision() {
    assertEquals("$1,234.50", formatCurrency(1234.5, locale = "en-US"))
    assertEquals("1.234,50 €", formatCurrency(1234.5, "EUR", "de-DE").replace('\u00a0', ' '))
    assertEquals("¥123", formatCurrency(123.4, "JPY", "en-US"))
    assertEquals("$12.3K", formatCurrencyCompact(12345.0, locale = "en-US"))
    assertEquals("$99", formatCurrencyCompact(99.0, locale = "en-US"))
    assertEquals("", formatCurrency(Double.NaN))
    assertEquals("", formatCurrencyCompact(Double.NEGATIVE_INFINITY))
  }
}
