package dev.molecule
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Fill
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import dev.molecule.resources.Res
import io.ktor.http.encodeURLParameter
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

data class IconPath(
  val d: String,
  val fill: String? = null,
  val evenOdd: Boolean = false,
  val opacity: Float = 1f,
  val scale: Float = 1f,
  val x: Float = 0f,
  val y: Float = 0f,
  val width: Float = 0f,
  val clipRule: String? = null,
) {
  init {
    require(opacity in 0f..1f && width >= 0 && scale > 0)
    require(d.all { it.isLetterOrDigit() || it.isWhitespace() || it in ".,+-" })
    require(fill == null || fill == "currentColor" || fill == "none" || fill.matches(Regex("#[0-9A-Fa-f]{3,8}")))
    require(clipRule == null || clipRule in setOf("evenodd", "nonzero"))
  }

  fun geometry(): Path =
    PathParser().parsePathString(d).toPath().apply {
      if (evenOdd)fillType = PathFillType.EvenOdd
    }
}

private val iconColorPattern =
  Regex(
    """^(#[A-Fa-f0-9]{3,8}|[a-zA-Z]+|rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+(\s*,\s*[0-9.]+)?\s*\)|hsla?\(\s*\d+\s*,\s*\d+%\s*,\s*\d+%(\s*,\s*[0-9.]+)?\s*\))$""",
  )

data class IconData(
  val paths: List<IconPath>,
  val viewBox: String = "0 0 20 20",
  val fill: String? = null,
  val stroke: String? = null,
  val strokeWidth: Float? = null,
  val strokeLinecap: String? = null,
  val strokeLinejoin: String? = null,
  val svg: String? = null,
) {
  val bounds = viewBox.split(' ').map { it.toFloat() }

  init {
    require(bounds.size == 4 && bounds.all { it.isFinite() } && bounds[2] > 0 && bounds[3] > 0)
    require(strokeLinecap == null || strokeLinecap in setOf("round", "butt", "square"))
    require(strokeLinejoin == null || strokeLinejoin in setOf("round", "miter", "bevel"))
  }

  fun dataUrl(color: String = "#6b7280"): String {
    require(iconColorPattern.matches(color.trim())) { "Invalid icon color: '$color'" }
    val cleanColor = color.trim()
    val svgDoc =
      buildString {
        append("<svg xmlns='http://www.w3.org/2000/svg' viewBox='$viewBox' color='$cleanColor'")
        if (fill != null) append(" fill='$fill'")
        if (stroke != null) append(" stroke='$stroke'")
        if (strokeWidth != null) append(" stroke-width='$strokeWidth'")
        if (strokeLinecap != null) append(" stroke-linecap='$strokeLinecap'")
        if (strokeLinejoin != null) append(" stroke-linejoin='$strokeLinejoin'")
        append(">")
        if (svg != null) {
          append(svg)
        } else {
          for (layer in paths) {
            val transform = "translate(${layer.x} ${layer.y}) scale(${layer.scale})"
            val layerFill = layer.fill ?: fill ?: "currentColor"
            append("<path d='${layer.d}' transform='$transform' opacity='${layer.opacity}'")
            if (layer.width > 0) {
              val cap = strokeLinecap ?: "round"
              append(" fill='none' stroke='$layerFill' stroke-width='${layer.width}' stroke-linecap='$cap'")
              if (strokeLinejoin != null) append(" stroke-linejoin='$strokeLinejoin'")
            } else {
              append(" fill='$layerFill'")
            }
            if (layer.evenOdd) append(" fill-rule='evenodd'")
            if (layer.clipRule != null) append(" clip-rule='${layer.clipRule}'")
            append("/>")
          }
        }
        append("</svg>")
      }
    return "url(\"data:image/svg+xml," + svgDoc.encodeURLParameter() + "\")"
  }
}

class IconSet(
  icons: Map<String, IconData>,
) {
  val entries = icons.toMap()

  fun getIcon(name: String): IconData = entries[name] ?: throw NoSuchElementException("Icon \"$name\" not found in the current icon set.")

  fun getIconDataUrl(
    name: String,
    color: String = "#6b7280",
  ) = getIcon(name).dataUrl(color)
}

val iconsKey = Key<IconSet>("icon-set")

fun Registry.setIconSet(set: IconSet) = setProvider(iconsKey, set)

fun Registry.getIconSet(): IconSet = get(iconsKey) ?: error("Icon set not configured. Call setIconSet() before reading icons.")

fun Registry.hasIconSet() = get(iconsKey) != null

fun Registry.getIcon(name: String): IconData = getIconSet().getIcon(name)

fun Registry.getIconDataUrl(
  name: String,
  color: String = "#6b7280",
): String = getIconSet().getIconDataUrl(name, color)

suspend fun moleculeIcons(): IconSet {
  val catalog = Json.parseToJsonElement(Res.readBytes("files/icons.json").decodeToString()).jsonObject
  return IconSet(
    catalog.mapValues { (_, record) ->
      val entry = record.jsonObject
      val layers =
        entry.getValue("paths").jsonArray.map { value ->
          val layer = value.jsonObject

          fun field(key: String) = layer[key]?.jsonPrimitive?.content

          fun number(
            key: String,
            default: Float = 0f,
          ) = field(key)?.toFloat() ?: default
          IconPath(
            requireNotNull(field("d")),
            field("fill"),
            field("fillRule") == "evenodd",
            number("opacity", 1f),
            number("scale", 1f),
            number("x"),
            number("y"),
            number("width"),
          )
        }
      IconData(layers, entry["viewBox"]?.jsonPrimitive?.content ?: "0 0 20 20")
    },
  )
}

@Composable
fun MoleculeIcon(
  icon: IconData,
  label: String? = null,
  size: Dp = LocalTokens.current.control / 2,
  color: Color = LocalContentColor.current,
) {
  val paths = remember(icon) { icon.paths.map { it.geometry() } }
  val desc = if (label == null)Modifier else Modifier.semantics { contentDescription = label }
  Canvas(Modifier.size(size).then(desc)) {
    val (left, top, width, height) = icon.bounds
    val factor = this.size.minDimension / maxOf(width, height)
    translate((this.size.width - width * factor) / 2, (this.size.height - height * factor) / 2) {
      scale(factor, Offset.Zero) {
        icon.paths.forEachIndexed { index, layer ->
          val tint = layer.fill?.takeIf { it.startsWith("#") }?.let { brandColor(it) } ?: color
          translate(layer.x - left, layer.y - top) {
            scale(layer.scale, Offset.Zero) {
              val style = if (layer.width == 0f)Fill else Stroke(layer.width, cap = StrokeCap.Round)
              drawPath(paths[index], tint, alpha = layer.opacity, style = style)
            }
          }
        }
      }
    }
  }
}

@Composable
fun MoleculeAuthBrandHeader(
  appName: String = "",
  tagline: String = "",
  icon: IconData? = null,
  gradient: Brush = Brush.linearGradient(listOf(MaterialTheme.colorScheme.primary, MaterialTheme.colorScheme.tertiary)),
  round: Boolean = true,
  wordmarkColor: Color = LocalContentColor.current,
  content: ContentSlot? = null,
) {
  Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
    if (content != null) {
      content()
    } else {
      if (icon != null) {
        val shape = if (round)CircleShape else MaterialTheme.shapes.medium
        Box(Modifier.size(LocalTokens.current.control).background(gradient, shape), contentAlignment = Alignment.Center) {
          MoleculeIcon(icon, color = MaterialTheme.colorScheme.onPrimary)
        }
      }
      Text(
        t("authBrandHeader.appName", "{{appName}}", mapOf("appName" to appName)),
        Modifier.semantics { heading() },
        wordmarkColor,
        style = MaterialTheme.typography.headlineMedium,
      )
      Text(t("authBrandHeader.tagline", "{{tagline}}", mapOf("tagline" to tagline)), style = MaterialTheme.typography.bodyMedium)
    }
  }
}
