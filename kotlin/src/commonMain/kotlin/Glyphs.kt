package dev.molecule
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.TextUnit
import dev.molecule.resources.Res
import dev.molecule.resources.glyph_ionicons
import dev.molecule.resources.glyph_symbols_filled
import dev.molecule.resources.glyph_symbols_outlined
import org.jetbrains.compose.resources.Font
import org.jetbrains.compose.resources.FontResource

enum class SymbolFace(
  val file: String,
  val font: FontResource,
) {
  Material("material", Res.font.glyph_symbols_outlined),
  MaterialFilled("material", Res.font.glyph_symbols_filled),
  Ionicons("ionicons", Res.font.glyph_ionicons),
}

class GlyphSet(
  val face: SymbolFace,
  val points: Map<String, Int>,
) {
  fun glyph(name: String): String? {
    val point = points[name] ?: return null
    require(point in 0..0x10ffff && point !in 0xd800..0xdfff)
    if (point < 0x10000)return point.toChar().toString()
    val offset = point - 0x10000
    return (0xd800 + (offset shr 10)).toChar().toString() + (0xdc00 + (offset and 1023)).toChar()
  }
}

suspend fun SymbolFace.load(): GlyphSet {
  val names = Res.readBytes("files/glyphs/$file.txt").decodeToString()
  return GlyphSet(
    this,
    names.lineSequence().filter { it.isNotBlank() }.associate {
      it.substringBefore(':') to it.substringAfter(':').toInt(16)
    },
  )
}

val glyphKey = Key<GlyphSet>("glyphs")

@Composable
fun MoleculeGlyph(
  set: GlyphSet,
  name: String,
  label: String? = null,
  size: TextUnit = MaterialTheme.typography.titleLarge.fontSize,
  color: Color = LocalContentColor.current,
  fallback: ContentSlot? = null,
) {
  val text = set.glyph(name)
  if (text == null) {
    fallback?.invoke()
    return
  }
  val family = FontFamily(Font(set.face.font))
  Text(
    text,
    Modifier.clearAndSetSemantics {
      if (label != null)contentDescription = label
    },
    fontSize = size,
    color = color,
    fontFamily = family,
  )
}
