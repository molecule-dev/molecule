package dev.molecule

import dev.molecule.resources.Res
import kotlinx.coroutines.runBlocking
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized
import java.awt.Font
import java.io.ByteArrayInputStream
import java.io.File
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

@RunWith(Parameterized::class)
class FontContractTest(
  private val module: String,
) {
  companion object {
    @JvmStatic
    @Parameterized.Parameters(name = "{0}")
    fun modules() = bundledFonts.map { it.packageName }
  }

  @Test fun resolvesAndLoadsPackagedFaces() {
    val registry = Registry()
    registry.bond(fontsKey, FontBook())
    val book = registry.getProvider(fontsKey)
    assertFalse(book.hasFontConfig())
    book.setFont(module)
    val current = book.getFontConfig().values.single()
    assertEquals(module, current.packageName)
    assertTrue(book.hasFont(current.role))
    assertEquals(current, book.getFont(current.role))
    val source = File("../packages/app/bonds/fonts/" + current.id)
    if (current.id == "system") {
      assertEquals("system-ui", current.family)
      assertEquals(FontRole.Sans, current.role)
      assertTrue(current.faces.isEmpty())
    } else {
      val files = File("src/commonMain/composeResources")
      val licenses = files.resolve("files/font-licenses/" + current.id).listFiles()!!.toList()
      assertTrue(licenses.isNotEmpty())
      for (file in licenses) {
        val packaged = runBlocking { Res.readBytes("files/font-licenses/" + current.id + "/" + file.name) }
        assertContentEquals(file.readBytes(), packaged)
        assertTrue(packaged.decodeToString().contains("SIL OPEN FONT LICENSE", ignoreCase = true))
      }
      val originals =
        if (source.resolve("src/provider.ts").isFile()) {
          val dir = source.resolve("font-sources").takeIf { it.isDirectory } ?: source.resolve("fonts")
          val provider = source.resolve("src/provider.ts").readText()
          assertTrue(provider.contains("family: '${current.family}'"))
          assertTrue(provider.contains("role: '${current.role.name.lowercase()}'"))
          dir.listFiles()!!.filter { it.extension == "ttf" }.sortedBy { it.name }
        } else {
          null
        }
      assertTrue(current.faces.isNotEmpty())
      if (originals != null)assertEquals(originals.size, current.faces.size)
      current.faces.forEachIndexed { i, face ->
        val bytes = runBlocking { Res.readBytes("font/${face.name}.ttf") }
        assertContentEquals(files.resolve("font/${face.name}.ttf").readBytes(), bytes)
        if (originals != null)assertContentEquals(originals[i].readBytes(), bytes)
        val font = Font.createFont(Font.TRUETYPE_FONT, ByteArrayInputStream(bytes))
        assertTrue(font.canDisplay('A') && font.canDisplay('0'), face.name)
        assertTrue(font.numGlyphs > 100)
      }
    }
    book.resetFonts()
    assertFalse(book.hasFont(current.role))
  }
}
