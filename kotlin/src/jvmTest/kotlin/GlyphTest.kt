package dev.molecule
import dev.molecule.resources.Res
import kotlinx.coroutines.runBlocking
import java.awt.Font
import java.io.ByteArrayInputStream
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class GlyphTest {
  private suspend fun checkFace(
    face: SymbolFace,
    file: String,
    count: Int,
    home: Int,
  ) {
    val set = face.load()
    val font = Font.createFont(Font.TRUETYPE_FONT, ByteArrayInputStream(Res.readBytes("font/glyph_$file.ttf")))
    assertEquals(count, set.points.size)
    assertEquals(home, set.points.getValue("home"))
    assertNull(set.glyph("missing-key"))
    for ((name, point) in set.points) {
      assertTrue(font.canDisplay(point), name)
      assertEquals(point, requireNotNull(set.glyph(name)).codePointAt(0), name)
    }
  }

  @Test fun materialFacesCoverEverySymbolIncludingSupplementaryPlanes() =
    runBlocking {
      checkFace(SymbolFace.Material, "symbols_outlined", 4266, 0xe88a)
      checkFace(SymbolFace.MaterialFilled, "symbols_filled", 4266, 0xe88a)
      assertEquals(
        2,
        SymbolFace.Material
          .load()
          .glyph("2d_2")
          ?.length,
      )
      assertTrue(Res.readBytes("files/glyphs/material-license.txt").decodeToString().contains("Apache License"))
    }

  @Test fun ioniconsCoversEveryCssNameAndShipsWithAttribution() =
    runBlocking {
      checkFace(SymbolFace.Ionicons, "ionicons", 733, 0xf144)
      assertTrue(Res.readBytes("files/glyphs/ionicons-notice.txt").decodeToString().contains("CC BY"))
      assertTrue(Res.readBytes("files/glyphs/ionicons-license.txt").decodeToString().contains("Drifty"))
    }
}
