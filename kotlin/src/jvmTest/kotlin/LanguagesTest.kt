package dev.molecule

import androidx.compose.ui.unit.LayoutDirection
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class LanguagesTest {
  @Test
  fun packagedLanguagesHandleRegionFallbackAndDirection() =
    runBlocking {
      val locales = languages()
      assertEquals(locales.size, locales.map { it.code }.toSet().size)
      assertTrue(locales.all { it.name.isNotBlank() })
      assertEquals("zh-TW", resolveLanguage("zh_tw", locales))
      assertEquals("fr", resolveLanguage("fr-CA", locales))
      assertEquals("en", resolveLanguage("../unknown", locales))
      assertEquals(LayoutDirection.Rtl, direction("ar"))
      assertEquals(LayoutDirection.Ltr, direction("de"))
      assertEquals(loadStrings("fr").t("auth.login.logIn"), loadStrings("FR-ca").t("auth.login.logIn"))
      assertEquals("en", loadStrings("xx").language)
    }
}
