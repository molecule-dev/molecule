package dev.molecule

import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.molecule.resources.Res
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class TokensTest {
  @Test
  fun themeMetricsAndColorsMatchAllPackedDesigns() =
    runBlocking {
      val themes = Json.parseToJsonElement(Res.readBytes("files/themes.json").decodeToString()).jsonArray
      assertEquals(4, themes.size)
      themes.forEach { raw ->
        val data = raw.jsonObject
        val tokens = Tokens(data)

        fun px(
          section: String,
          key: String,
        ) = data
          .getValue(section)
          .jsonObject
          .getValue(key)
          .jsonPrimitive.content
          .removeSuffix("px")
          .toInt()
          .dp
        assertEquals(px("spacing", "md"), tokens.gap)
        assertEquals(px("spacing", "xxxl"), tokens.control)
        assertEquals(px("breakpoints", "mobileL"), tokens.width)
        assertEquals(
          androidx.compose.foundation.shape
            .RoundedCornerShape(px("borderRadius", "lg")),
          tokens.shapes.medium,
        )
        val typography = data.getValue("typography").jsonObject
        val rem =
          typography
            .getValue("fontSize")
            .jsonObject
            .getValue("2xl")
            .jsonPrimitive.content
            .removeSuffix("rem")
            .toFloat()
        assertEquals((16 * rem).sp, tokens.typography.headlineMedium.fontSize)
        assertEquals(
          FontWeight(
            typography
              .getValue("fontWeight")
              .jsonObject
              .getValue("semibold")
              .jsonPrimitive.content
              .toInt(),
          ),
          tokens.typography.headlineMedium.fontWeight,
        )
        data.getValue("colors").jsonObject.forEach { (name, value) ->
          val color = tokens.color(name)
          val rawColor = value.jsonPrimitive.content
          if (rawColor.startsWith("#")) {
            val rgb = rawColor.drop(1).toInt(16)
            assertEquals((rgb shr 16) / 255f, color.red, 0.005f)
            assertEquals(((rgb shr 8) and 255) / 255f, color.green, 0.005f)
            assertEquals((rgb and 255) / 255f, color.blue, 0.005f)
            assertEquals(1f, color.alpha)
          } else {
            val rgba =
              rawColor
                .substringAfter('(')
                .substringBefore(')')
                .split(',')
                .map { it.trim().toFloat() }
            assertEquals(rgba[3], color.alpha, 0.005f)
            assertTrue(color.alpha in 0f..1f)
          }
        }
      }
    }
}
