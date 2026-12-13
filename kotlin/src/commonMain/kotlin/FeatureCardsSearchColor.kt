package dev.molecule

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TriStateCheckbox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.KeyEvent
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import androidx.compose.ui.input.key.Key as ComposeKey

// ---------------------------------------------------------------------------
// 6. Card Grid Feature (card-grid-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

enum class CardGridGap(
  val multiplier: Float,
) {
  Xs(0.25f),
  Sm(0.5f),
  Md(1f),
  Lg(1.5f),
}

data class BentoGridItem(
  val id: String,
  val colSpan: Int = 4,
  val rowSpan: Int = 1,
  val area: String? = null,
  val content: ContentSlot,
)

@Composable
fun <T> MoleculeResponsiveCardGrid(
  items: List<T>,
  key: (T) -> String,
  columns: Int = 3,
  gap: CardGridGap = CardGridGap.Md,
  loading: Boolean = false,
  skeletonCount: Int = 6,
  selectedIds: Set<String> = emptySet(),
  onItemClick: ((T) -> Unit)? = null,
  onToggleSelect: ((T) -> Unit)? = null,
  emptyState: ContentSlot? = null,
  modifier: Modifier = Modifier,
  itemContent: @Composable (T, Boolean) -> Unit,
) {
  val tokens = LocalTokens.current
  val spacing = tokens.gap * gap.multiplier
  val clampedColumns = columns.coerceIn(1, 6)

  BoxWithConstraints(modifier.fillMaxWidth()) {
    val activeColumns = if (maxWidth < tokens.width) 1 else clampedColumns
    when {
      loading -> {
        val count = skeletonCount.coerceAtLeast(1)
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(spacing)) {
          val indices = (0 until count).toList()
          for (rowIndices in indices.chunked(activeColumns)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(spacing)) {
              for (slot in rowIndices) {
                val skeletonLabel = t("cardGrid.loadingItem", "Loading item {{n}}", mapOf("n" to (slot + 1).toString()))
                Card(
                  Modifier
                    .weight(1f)
                    .height(tokens.control * 2)
                    .semantics { contentDescription = skeletonLabel },
                ) {
                  Box(
                    Modifier
                      .fillMaxWidth()
                      .padding(tokens.gap)
                      .height(tokens.gap)
                      .background(MaterialTheme.colorScheme.surfaceVariant, RoundedCornerShape(4.dp)),
                  )
                }
              }
              repeat(activeColumns - rowIndices.size) { Spacer(Modifier.weight(1f)) }
            }
          }
        }
      }
      items.isEmpty() -> {
        if (emptyState != null) {
          emptyState()
        } else {
          MoleculeEmptyState(
            title = t("cardGrid.empty", "No items to display"),
          )
        }
      }
      else -> {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(spacing)) {
          for (rowItems in items.chunked(activeColumns)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(spacing)) {
              for (item in rowItems) {
                val id = key(item)
                val isSelected = id in selectedIds
                val border = if (isSelected) BorderStroke(tokens.gap / 8, MaterialTheme.colorScheme.primary) else null
                val cardModifier =
                  Modifier
                    .weight(1f)
                    .semantics { selected = isSelected }
                    .let { base ->
                      when {
                        onItemClick != null -> base.clickable(role = Role.Button) { onItemClick(item) }
                        onToggleSelect != null -> base.clickable(role = Role.Checkbox) { onToggleSelect(item) }
                        else -> base
                      }
                    }
                Card(modifier = cardModifier, border = border) {
                  Column(Modifier.padding(tokens.gap), verticalArrangement = Arrangement.spacedBy(tokens.gap / 2)) {
                    if (onToggleSelect != null && onItemClick != null) {
                      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        Checkbox(
                          checked = isSelected,
                          onCheckedChange = { onToggleSelect(item) },
                          modifier = Modifier.semantics { contentDescription = "Select $id" },
                        )
                      }
                    }
                    itemContent(item, isSelected)
                  }
                }
              }
              repeat(activeColumns - rowItems.size) { Spacer(Modifier.weight(1f)) }
            }
          }
        }
      }
    }
  }
}

@Composable
fun MoleculeResponsiveBentoGrid(
  items: List<BentoGridItem>,
  columns: Int = 12,
  gap: CardGridGap = CardGridGap.Md,
  modifier: Modifier = Modifier,
) {
  val totalColumns = columns.coerceAtLeast(1)
  val spacing = LocalTokens.current.gap * gap.multiplier
  val rows =
    remember(items, totalColumns) {
      buildList {
        var current = mutableListOf<BentoGridItem>()
        var used = 0
        for (item in items) {
          val span = item.colSpan.coerceIn(1, totalColumns)
          if (current.isNotEmpty() && used + span > totalColumns) {
            add(current.toList())
            current = mutableListOf()
            used = 0
          }
          current.add(item)
          used += span
        }
        if (current.isNotEmpty()) add(current.toList())
      }
    }
  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(spacing)) {
    for (row in rows) {
      val rowUsed = row.sumOf { it.colSpan.coerceIn(1, totalColumns) }
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(spacing)) {
        for (item in row) {
          val span = item.colSpan.coerceIn(1, totalColumns)
          val minHeight = LocalTokens.current.control * item.rowSpan.coerceAtLeast(1)
          Card(Modifier.weight(span.toFloat()).height(minHeight * 2)) {
            Box(Modifier.padding(LocalTokens.current.gap)) {
              item.content()
            }
          }
        }
        val remaining = totalColumns - rowUsed
        if (remaining > 0) Spacer(Modifier.weight(remaining.toFloat()))
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 7. Client Search Feature (client-search-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

class ListNavigationState(
  initialCount: Int,
  initialIndex: Int = -1,
  val loop: Boolean = true,
) {
  var count by mutableIntStateOf(initialCount.coerceAtLeast(0))
    private set

  var activeIndex by mutableIntStateOf(clampIndex(initialIndex, initialCount))
    private set

  private fun clampIndex(
    index: Int,
    size: Int,
  ): Int =
    when {
      size <= 0 -> -1
      index < -1 -> -1
      index >= size -> size - 1
      else -> index
    }

  fun updateCount(newCount: Int) {
    count = newCount.coerceAtLeast(0)
    activeIndex = clampIndex(activeIndex, count)
  }

  fun setIndex(index: Int) {
    activeIndex = clampIndex(index, count)
  }

  fun moveDown(): Int {
    if (count <= 0) {
      activeIndex = -1
      return -1
    }
    activeIndex =
      when {
        activeIndex < 0 -> 0
        activeIndex + 1 < count -> activeIndex + 1
        loop -> 0
        else -> count - 1
      }
    return activeIndex
  }

  fun moveUp(): Int {
    if (count <= 0) {
      activeIndex = -1
      return -1
    }
    activeIndex =
      when {
        activeIndex < 0 -> count - 1
        activeIndex - 1 >= 0 -> activeIndex - 1
        loop -> count - 1
        else -> 0
      }
    return activeIndex
  }

  fun moveHome(): Int {
    activeIndex = if (count > 0) 0 else -1
    return activeIndex
  }

  fun moveEnd(): Int {
    activeIndex = if (count > 0) count - 1 else -1
    return activeIndex
  }

  fun reset() {
    activeIndex = -1
  }
}

fun parseHashSearchQuery(
  hash: String,
  legacyField: String? = null,
): String {
  val stripped = hash.removePrefix("#").trim()
  if (stripped.isEmpty()) return ""
  if (stripped.startsWith("q=")) {
    return decodeSimpleQueryComponent(stripped.removePrefix("q="))
  }
  if (!legacyField.isNullOrBlank()) {
    return "$legacyField:$stripped"
  }
  return ""
}

fun formatHashSearchQuery(query: String): String {
  val trimmed = query.trim()
  if (trimmed.isEmpty()) return ""
  return "#q=${encodeSimpleQueryComponent(trimmed)}"
}

private fun encodeSimpleQueryComponent(value: String): String =
  buildString {
    for (ch in value) {
      when {
        ch.isLetterOrDigit() || ch in "-_.~" -> append(ch)
        ch == ' ' -> append("%20")
        else -> {
          val bytes = ch.toString().encodeToByteArray()
          for (b in bytes) {
            append('%')
            append((b.toInt() and 0xFF).toString(16).uppercase().padStart(2, '0'))
          }
        }
      }
    }
  }

private fun decodeSimpleQueryComponent(value: String): String {
  val out = mutableListOf<Byte>()
  var i = 0
  while (i < value.length) {
    val ch = value[i]
    if (ch == '%' && i + 2 < value.length) {
      val hex = value.substring(i + 1, i + 3).toIntOrNull(16)
      if (hex != null) {
        out.add(hex.toByte())
        i += 3
        continue
      }
    }
    if (ch == '+') {
      out.add(' '.code.toByte())
    } else {
      for (b in ch.toString().encodeToByteArray()) out.add(b)
    }
    i++
  }
  return out.toByteArray().decodeToString()
}

@Composable
fun <T> MoleculeClientSearchBox(
  index: ClientSearchIndex<T>,
  itemTitle: (T) -> String,
  itemSubtitle: ((T) -> String?)? = null,
  onSelect: (SearchHit<T>) -> Unit,
  initialQuery: String = "",
  debounceMs: Long = 150L,
  limit: Int = 50,
  placeholder: String? = null,
  emptyMessage: String? = null,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  var rawQuery by remember(initialQuery) { mutableStateOf(initialQuery) }
  var debouncedQuery by remember(initialQuery) { mutableStateOf(initialQuery) }

  LaunchedEffect(rawQuery, debounceMs) {
    if (debounceMs > 0L && rawQuery != debouncedQuery) {
      delay(debounceMs)
    }
    debouncedQuery = rawQuery
  }

  val parsed = remember(debouncedQuery, index) { SearchQuery.parse(debouncedQuery, index.options.filterFields) }
  val hits = remember(index, parsed, limit) { index.search(parsed.copy(limit = limit)) }
  val nav = remember { ListNavigationState(hits.size) }
  LaunchedEffect(hits.size) { nav.updateCount(hits.size) }

  val highlightTerms =
    remember(parsed) {
      (parsed.text.split(Regex("\\s+")).filter { it.isNotBlank() } + parsed.phrases).distinct()
    }
  val highlightBg = MaterialTheme.colorScheme.primaryContainer

  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
    Row(
      Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(gap / 2),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      val inputDesc = placeholder ?: t("clientSearch.placeholder", "Search…")
      OutlinedTextField(
        value = rawQuery,
        onValueChange = { rawQuery = it },
        modifier =
          Modifier
            .weight(1f)
            .semantics { contentDescription = inputDesc }
            .onPreviewKeyEvent { event ->
              if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
              when (event.key) {
                ComposeKey.DirectionDown -> {
                  nav.moveDown()
                  true
                }
                ComposeKey.DirectionUp -> {
                  nav.moveUp()
                  true
                }
                ComposeKey.MoveHome -> {
                  nav.moveHome()
                  true
                }
                ComposeKey.MoveEnd -> {
                  nav.moveEnd()
                  true
                }
                ComposeKey.Enter -> {
                  val target = hits.getOrNull(nav.activeIndex) ?: hits.firstOrNull()
                  if (target != null) {
                    onSelect(target)
                    true
                  } else {
                    false
                  }
                }
                ComposeKey.Escape -> {
                  if (rawQuery.isNotEmpty()) {
                    rawQuery = ""
                    nav.reset()
                    true
                  } else {
                    false
                  }
                }
                else -> false
              }
            },
        singleLine = true,
        placeholder = { Text(placeholder ?: t("clientSearch.placeholder", "Search…")) },
      )
      if (rawQuery.isNotEmpty()) {
        TextButton(onClick = {
          rawQuery = ""
          nav.reset()
        }) {
          Text(t("clientSearch.clear", "Clear"))
        }
      }
    }

    if (parsed.filters.isNotEmpty()) {
      FlowRow(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(gap / 2),
        verticalArrangement = Arrangement.spacedBy(gap / 4),
      ) {
        parsed.filters.forEachIndexed { filterIndex, filter ->
          val prefix = if (filter.negate) "−" else ""
          val label = "$prefix${filter.field}:${filter.values.joinToString(",")}"
          FilterChip(
            selected = true,
            onClick = {
              val remaining = parsed.filters.filterIndexed { i, _ -> i != filterIndex }
              rawQuery = parsed.copy(filters = remaining).format()
            },
            label = { Text("$label ×") },
          )
        }
      }
    }

    if (hits.isEmpty()) {
      MoleculeEmptyState(
        title = emptyMessage ?: t("clientSearch.empty", "No matching results"),
      )
    } else {
      Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 4)) {
        hits.forEachIndexed { idx, hit ->
          val active = idx == nav.activeIndex
          val border = if (active) BorderStroke(gap / 8, MaterialTheme.colorScheme.primary) else null
          Card(
            Modifier
              .fillMaxWidth()
              .semantics { selected = active }
              .clickable(role = Role.Button) {
                nav.setIndex(idx)
                onSelect(hit)
              },
            border = border,
          ) {
            Column(Modifier.padding(gap / 2), verticalArrangement = Arrangement.spacedBy(gap / 4)) {
              val title = itemTitle(hit.doc)
              val terms = (hit.terms.toList() + highlightTerms).distinct()
              val highlightedTitle =
                buildAnnotatedString {
                  for (seg in highlightMatches(title, terms)) {
                    if (seg.hit) {
                      withStyle(SpanStyle(fontWeight = FontWeight.Bold, background = highlightBg)) {
                        append(seg.text)
                      }
                    } else {
                      append(seg.text)
                    }
                  }
                }
              Text(highlightedTitle, style = MaterialTheme.typography.titleSmall)
              itemSubtitle?.invoke(hit.doc)?.let { subtitle ->
                val highlightedSubtitle =
                  buildAnnotatedString {
                    for (seg in highlightMatches(subtitle, terms)) {
                      if (seg.hit) {
                        withStyle(SpanStyle(fontWeight = FontWeight.Bold, background = highlightBg)) {
                          append(seg.text)
                        }
                      } else {
                        append(seg.text)
                      }
                    }
                  }
                Text(highlightedSubtitle, style = MaterialTheme.typography.bodySmall)
              }
            }
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 8. Color Picker Feature (color-picker-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

data class RgbColor(
  val r: Int,
  val g: Int,
  val b: Int,
  val a: Float = 1f,
)

data class HsvColor(
  val h: Double,
  val s: Double,
  val v: Double,
)

data class HslColor(
  val h: Double,
  val s: Double,
  val l: Double,
)

val defaultColorPickerSwatches: List<String> =
  listOf(
    "#ef4444",
    "#f97316",
    "#eab308",
    "#22c55e",
    "#06b6d4",
    "#3b82f6",
    "#8b5cf6",
    "#ec4899",
    "#111827",
    "#ffffff",
  )

fun isValidHexColor(hex: String): Boolean {
  val stripped = hex.trim().removePrefix("#")
  if (stripped.length != 3 && stripped.length != 6 && stripped.length != 8) return false
  return stripped.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }
}

fun hexToRgb(hex: String): RgbColor {
  val clean = hex.trim().removePrefix("#")
  return when (clean.length) {
    3 -> {
      val r = "${clean[0]}${clean[0]}".toIntOrNull(16)
      val g = "${clean[1]}${clean[1]}".toIntOrNull(16)
      val b = "${clean[2]}${clean[2]}".toIntOrNull(16)
      if (r != null && g != null && b != null) RgbColor(r, g, b, 1f) else RgbColor(0, 0, 0, 1f)
    }
    6 -> {
      val r = clean.substring(0, 2).toIntOrNull(16)
      val g = clean.substring(2, 4).toIntOrNull(16)
      val b = clean.substring(4, 6).toIntOrNull(16)
      if (r != null && g != null && b != null) RgbColor(r, g, b, 1f) else RgbColor(0, 0, 0, 1f)
    }
    8 -> {
      val r = clean.substring(0, 2).toIntOrNull(16)
      val g = clean.substring(2, 4).toIntOrNull(16)
      val b = clean.substring(4, 6).toIntOrNull(16)
      val a = clean.substring(6, 8).toIntOrNull(16)
      if (r != null && g != null && b != null && a != null) {
        RgbColor(r, g, b, a / 255f)
      } else {
        RgbColor(0, 0, 0, 1f)
      }
    }
    else -> RgbColor(0, 0, 0, 1f)
  }
}

private fun channelToHex(value: Int): String =
  value
    .coerceIn(0, 255)
    .toString(16)
    .padStart(2, '0')
    .lowercase()

fun rgbToHex(
  rgb: RgbColor,
  includeAlpha: Boolean = false,
): String {
  val base = "#${channelToHex(rgb.r)}${channelToHex(rgb.g)}${channelToHex(rgb.b)}"
  return if (includeAlpha) base + channelToHex((rgb.a.coerceIn(0f, 1f) * 255f).roundToInt()) else base
}

fun rgbToHsv(rgb: RgbColor): HsvColor {
  val rn = rgb.r.coerceIn(0, 255) / 255.0
  val gn = rgb.g.coerceIn(0, 255) / 255.0
  val bn = rgb.b.coerceIn(0, 255) / 255.0
  val maxC = max(rn, max(gn, bn))
  val minC = min(rn, min(gn, bn))
  val d = maxC - minC
  var h = 0.0
  if (d != 0.0) {
    h =
      when (maxC) {
        rn -> ((gn - bn) / d) % 6.0
        gn -> ((bn - rn) / d) + 2.0
        else -> ((rn - gn) / d) + 4.0
      } * 60.0
    if (h < 0.0) h += 360.0
  }
  val s = if (maxC == 0.0) 0.0 else d / maxC
  return HsvColor(h, s, maxC)
}

fun hsvToRgb(
  hsv: HsvColor,
  alpha: Float = 1f,
): RgbColor {
  val hh = ((hsv.h % 360.0) + 360.0) % 360.0
  val ss = hsv.s.coerceIn(0.0, 1.0)
  val vv = hsv.v.coerceIn(0.0, 1.0)
  val c = vv * ss
  val x = c * (1.0 - abs((hh / 60.0) % 2.0 - 1.0))
  val m = vv - c
  val (r1, g1, b1) =
    when {
      hh < 60.0 -> Triple(c, x, 0.0)
      hh < 120.0 -> Triple(x, c, 0.0)
      hh < 180.0 -> Triple(0.0, c, x)
      hh < 240.0 -> Triple(0.0, x, c)
      hh < 300.0 -> Triple(x, 0.0, c)
      else -> Triple(c, 0.0, x)
    }
  return RgbColor(
    r = ((r1 + m) * 255.0).roundToInt().coerceIn(0, 255),
    g = ((g1 + m) * 255.0).roundToInt().coerceIn(0, 255),
    b = ((b1 + m) * 255.0).roundToInt().coerceIn(0, 255),
    a = alpha.coerceIn(0f, 1f),
  )
}

fun rgbToHsl(rgb: RgbColor): HslColor {
  val rn = rgb.r.coerceIn(0, 255) / 255.0
  val gn = rgb.g.coerceIn(0, 255) / 255.0
  val bn = rgb.b.coerceIn(0, 255) / 255.0
  val maxC = max(rn, max(gn, bn))
  val minC = min(rn, min(gn, bn))
  val l = (maxC + minC) / 2.0
  val d = maxC - minC
  if (d == 0.0) return HslColor(0.0, 0.0, l)
  val s = d / (1.0 - abs(2.0 * l - 1.0))
  var h =
    when (maxC) {
      rn -> ((gn - bn) / d) % 6.0
      gn -> ((bn - rn) / d) + 2.0
      else -> ((rn - gn) / d) + 4.0
    } * 60.0
  if (h < 0.0) h += 360.0
  return HslColor(h, s.coerceIn(0.0, 1.0), l.coerceIn(0.0, 1.0))
}

fun hslToRgb(
  hsl: HslColor,
  alpha: Float = 1f,
): RgbColor {
  val hh = ((hsl.h % 360.0) + 360.0) % 360.0
  val ss = hsl.s.coerceIn(0.0, 1.0)
  val ll = hsl.l.coerceIn(0.0, 1.0)
  val c = (1.0 - abs(2.0 * ll - 1.0)) * ss
  val x = c * (1.0 - abs((hh / 60.0) % 2.0 - 1.0))
  val m = ll - c / 2.0
  val (r1, g1, b1) =
    when {
      hh < 60.0 -> Triple(c, x, 0.0)
      hh < 120.0 -> Triple(x, c, 0.0)
      hh < 180.0 -> Triple(0.0, c, x)
      hh < 240.0 -> Triple(0.0, x, c)
      hh < 300.0 -> Triple(x, 0.0, c)
      else -> Triple(c, 0.0, x)
    }
  return RgbColor(
    r = ((r1 + m) * 255.0).roundToInt().coerceIn(0, 255),
    g = ((g1 + m) * 255.0).roundToInt().coerceIn(0, 255),
    b = ((b1 + m) * 255.0).roundToInt().coerceIn(0, 255),
    a = alpha.coerceIn(0f, 1f),
  )
}

fun formatColorString(
  rgb: RgbColor,
  format: ColorFormat,
  includeAlpha: Boolean = false,
): String {
  val alphaPct = (rgb.a.coerceIn(0f, 1f) * 100f).roundToInt()
  return when (format) {
    ColorFormat.Hex -> rgbToHex(rgb, includeAlpha)
    ColorFormat.Rgb ->
      if (includeAlpha) {
        "rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, $alphaPct%)"
      } else {
        "rgb(${rgb.r}, ${rgb.g}, ${rgb.b})"
      }
    ColorFormat.Hsl -> {
      val hsl = rgbToHsl(rgb)
      val h = hsl.h.roundToInt()
      val s = (hsl.s * 100.0).roundToInt()
      val l = (hsl.l * 100.0).roundToInt()
      if (includeAlpha) "hsla($h, $s%, $l%, $alphaPct%)" else "hsl($h, $s%, $l%)"
    }
  }
}

private fun RgbColor.toComposeColor(): Color = Color(r / 255f, g / 255f, b / 255f, a.coerceIn(0f, 1f))

@Composable
fun MoleculeColorPicker(
  value: String,
  onChange: (String) -> Unit,
  swatches: List<String> = defaultColorPickerSwatches,
  showAlpha: Boolean = false,
  initialFormat: ColorFormat = ColorFormat.Hex,
  onEyedropper: (() -> String?)? = null,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  val rgb = remember(value) { hexToRgb(value) }
  val hsv = remember(rgb) { rgbToHsv(rgb) }
  var format by remember(initialFormat) { mutableStateOf(initialFormat) }
  var hexDraft by remember(value, showAlpha) { mutableStateOf(rgbToHex(rgb, showAlpha)) }
  val draftValid = isValidHexColor(hexDraft)

  MoleculeCard {
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
      Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(gap),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Box(
          Modifier
            .size(56.dp)
            .background(rgb.toComposeColor(), RoundedCornerShape(8.dp))
            .border(1.dp, MaterialTheme.colorScheme.outline, RoundedCornerShape(8.dp))
            .semantics { contentDescription = "Selected color ${rgbToHex(rgb, showAlpha)}" },
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(gap / 4)) {
          Text(formatColorString(rgb, format, showAlpha), style = MaterialTheme.typography.titleMedium)
          Row(horizontalArrangement = Arrangement.spacedBy(gap / 4)) {
            for (candidate in ColorFormat.entries) {
              FilterChip(
                selected = format == candidate,
                onClick = { format = candidate },
                label = { Text(candidate.name.uppercase()) },
              )
            }
          }
        }
        if (onEyedropper != null) {
          OutlinedButton(onClick = {
            val sampled = onEyedropper()
            if (sampled != null && isValidHexColor(sampled)) {
              val normalized = rgbToHex(hexToRgb(sampled), showAlpha)
              hexDraft = normalized
              onChange(normalized)
            }
          }) {
            Text(t("colorPicker.eyedropper", "Eyedropper"))
          }
        }
      }

      Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(gap / 2),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        OutlinedTextField(
          value = hexDraft,
          onValueChange = { next ->
            hexDraft = next
            if (isValidHexColor(next)) {
              onChange(rgbToHex(hexToRgb(next), showAlpha))
            }
          },
          modifier = Modifier.weight(1f),
          singleLine = true,
          isError = !draftValid,
          label = { Text(t("colorPicker.hexInput", "Hex code")) },
        )
        if (!draftValid) {
          TextButton(onClick = { hexDraft = rgbToHex(rgb, showAlpha) }) {
            Text(t("colorPicker.revert", "Revert"))
          }
        }
      }

      Column {
        Text("${t("colorPicker.hue", "Hue")}: ${hsv.h.roundToInt()}°")
        Slider(
          value = hsv.h.toFloat(),
          onValueChange = { newHue ->
            val updated = hsvToRgb(hsv.copy(h = newHue.toDouble()), rgb.a)
            val hex = rgbToHex(updated, showAlpha)
            hexDraft = hex
            onChange(hex)
          },
          valueRange = 0f..360f,
          modifier = Modifier.semantics { contentDescription = "Hue" },
        )
        Text("${t("colorPicker.saturation", "Saturation")}: ${(hsv.s * 100.0).roundToInt()}%")
        Slider(
          value = hsv.s.toFloat(),
          onValueChange = { newSat ->
            val updated = hsvToRgb(hsv.copy(s = newSat.toDouble()), rgb.a)
            val hex = rgbToHex(updated, showAlpha)
            hexDraft = hex
            onChange(hex)
          },
          valueRange = 0f..1f,
          modifier = Modifier.semantics { contentDescription = "Saturation" },
        )
        Text("${t("colorPicker.value", "Value")}: ${(hsv.v * 100.0).roundToInt()}%")
        Slider(
          value = hsv.v.toFloat(),
          onValueChange = { newVal ->
            val updated = hsvToRgb(hsv.copy(v = newVal.toDouble()), rgb.a)
            val hex = rgbToHex(updated, showAlpha)
            hexDraft = hex
            onChange(hex)
          },
          valueRange = 0f..1f,
          modifier = Modifier.semantics { contentDescription = "Value" },
        )
        if (showAlpha) {
          Text("${t("colorPicker.alpha", "Alpha")}: ${(rgb.a * 100f).roundToInt()}%")
          Slider(
            value = rgb.a.coerceIn(0f, 1f),
            onValueChange = { newAlpha ->
              val updated = rgb.copy(a = newAlpha.coerceIn(0f, 1f))
              val hex = rgbToHex(updated, true)
              hexDraft = hex
              onChange(hex)
            },
            valueRange = 0f..1f,
            modifier = Modifier.semantics { contentDescription = "Alpha" },
          )
        }
      }

      if (swatches.isNotEmpty()) {
        FlowRow(
          Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(gap / 2),
          verticalArrangement = Arrangement.spacedBy(gap / 2),
        ) {
          for (swatch in swatches) {
            val swatchRgb = hexToRgb(swatch)
            val normalizedSwatch = rgbToHex(swatchRgb, showAlpha)
            val isActive = normalizedSwatch.equals(rgbToHex(rgb, showAlpha), ignoreCase = true)
            Box(
              Modifier
                .size(28.dp)
                .background(swatchRgb.toComposeColor(), RoundedCornerShape(6.dp))
                .border(
                  if (isActive) 2.dp else 1.dp,
                  if (isActive) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outline,
                  RoundedCornerShape(6.dp),
                ).semantics {
                  contentDescription = "Swatch $swatch"
                  selected = isActive
                }.clickable(role = Role.RadioButton) {
                  hexDraft = normalizedSwatch
                  onChange(normalizedSwatch)
                },
            )
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 9. Keyboard Shortcuts Feature (keyboard-shortcuts-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

fun expandShortcutKeys(keys: List<String>): List<String> =
  buildList {
    for (raw in keys) {
      val normalized = raw.trim().lowercase()
      if (normalized.isEmpty()) continue
      if ("mod+" in normalized) {
        add(normalized.replace("mod+", "ctrl+"))
        add(normalized.replace("mod+", "command+"))
      } else {
        add(normalized)
      }
    }
  }

fun formatShortcutChord(chord: ShortcutChord): String {
  val parts = mutableListOf<String>()
  if (chord.ctrl) parts.add("Ctrl")
  if (chord.meta) parts.add("Cmd")
  if (chord.alt) parts.add("Alt")
  if (chord.shift) parts.add("Shift")
  parts.add(formatComposeKeyLabel(chord.key))
  return parts.joinToString("+")
}

private fun formatComposeKeyLabel(key: ComposeKey): String =
  when (key) {
    ComposeKey.A -> "A"
    ComposeKey.B -> "B"
    ComposeKey.C -> "C"
    ComposeKey.D -> "D"
    ComposeKey.E -> "E"
    ComposeKey.F -> "F"
    ComposeKey.G -> "G"
    ComposeKey.H -> "H"
    ComposeKey.I -> "I"
    ComposeKey.J -> "J"
    ComposeKey.K -> "K"
    ComposeKey.L -> "L"
    ComposeKey.M -> "M"
    ComposeKey.N -> "N"
    ComposeKey.O -> "O"
    ComposeKey.P -> "P"
    ComposeKey.Q -> "Q"
    ComposeKey.R -> "R"
    ComposeKey.S -> "S"
    ComposeKey.T -> "T"
    ComposeKey.U -> "U"
    ComposeKey.V -> "V"
    ComposeKey.W -> "W"
    ComposeKey.X -> "X"
    ComposeKey.Y -> "Y"
    ComposeKey.Z -> "Z"
    ComposeKey.Zero -> "0"
    ComposeKey.One -> "1"
    ComposeKey.Two -> "2"
    ComposeKey.Three -> "3"
    ComposeKey.Four -> "4"
    ComposeKey.Five -> "5"
    ComposeKey.Six -> "6"
    ComposeKey.Seven -> "7"
    ComposeKey.Eight -> "8"
    ComposeKey.Nine -> "9"
    ComposeKey.Escape -> "Esc"
    ComposeKey.Enter -> "Enter"
    ComposeKey.Tab -> "Tab"
    ComposeKey.Spacebar -> "Space"
    ComposeKey.Backspace -> "Backspace"
    ComposeKey.Delete -> "Delete"
    ComposeKey.Slash -> "/"
    ComposeKey.DirectionUp -> "↑"
    ComposeKey.DirectionDown -> "↓"
    ComposeKey.DirectionLeft -> "←"
    ComposeKey.DirectionRight -> "→"
    ComposeKey.MoveHome -> "Home"
    ComposeKey.MoveEnd -> "End"
    else -> key.toString().removePrefix("Key: ")
  }

data class ShortcutBindingEntry(
  val id: String,
  val group: String,
  val keysLabel: String,
  val description: String,
  val customizable: Boolean = false,
)

@Composable
fun RememberMoleculeShortcut(
  provider: KeyboardShortcutsProvider,
  keys: ShortcutChord,
  description: String? = null,
  scope: String = "all",
  enabled: Boolean = true,
  preventDefault: Boolean = true,
  onTrigger: (KeyEvent) -> Unit,
) {
  val latestHandler by rememberUpdatedState(onTrigger)
  DisposableEffect(provider, keys, description, scope, enabled, preventDefault) {
    if (!enabled) {
      onDispose {}
    } else {
      val unregister =
        provider.register(
          Shortcut(
            keys = keys,
            description = description,
            scope = scope,
            preventDefault = preventDefault,
            handler = { event -> latestHandler(event) },
          ),
        )
      onDispose { unregister() }
    }
  }
}

@Composable
fun MoleculeShortcutKeycap(
  keys: String,
  modifier: Modifier = Modifier,
) {
  Surface(
    modifier = modifier,
    shape = RoundedCornerShape(4.dp),
    color = MaterialTheme.colorScheme.surfaceVariant,
    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
  ) {
    Text(
      text = keys,
      modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
      style = MaterialTheme.typography.labelMedium,
    )
  }
}

@Composable
fun MoleculeShortcutsHelpModal(
  open: Boolean,
  shortcuts: List<ShortcutBindingEntry>,
  onDismiss: () -> Unit,
  onRebind: ((id: String, newKeysLabel: String) -> Unit)? = null,
  title: String? = null,
  modifier: Modifier = Modifier,
) {
  if (!open) return
  val gap = LocalTokens.current.gap
  var query by remember { mutableStateOf("") }
  var capturingId by remember { mutableStateOf<String?>(null) }
  var customDraft by remember { mutableStateOf("") }

  val filtered =
    remember(shortcuts, query) {
      val q = query.trim().lowercase()
      if (q.isEmpty()) {
        shortcuts
      } else {
        shortcuts.filter {
          it.description.lowercase().contains(q) ||
            it.group.lowercase().contains(q) ||
            it.keysLabel.lowercase().contains(q)
        }
      }
    }
  val grouped = remember(filtered) { filtered.groupBy { it.group } }

  AlertDialog(
    onDismissRequest = onDismiss,
    modifier = modifier,
    title = { Text(title ?: t("shortcuts.helpTitle", "Keyboard shortcuts")) },
    text = {
      Column(
        Modifier
          .fillMaxWidth()
          .verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(gap / 2),
      ) {
        val filterPlaceholder = t("shortcuts.searchPlaceholder", "Filter shortcuts…")
        OutlinedTextField(
          value = query,
          onValueChange = { query = it },
          modifier = Modifier.fillMaxWidth().semantics { contentDescription = filterPlaceholder },
          singleLine = true,
          placeholder = { Text(filterPlaceholder) },
        )
        if (grouped.isEmpty()) {
          Text(t("shortcuts.noMatches", "No matching shortcuts."))
        } else {
          grouped.forEach { (groupName, groupEntries) ->
            Text(groupName, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
            for (entry in groupEntries) {
              Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
              ) {
                Text(entry.description, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                Row(horizontalArrangement = Arrangement.spacedBy(gap / 4), verticalAlignment = Alignment.CenterVertically) {
                  MoleculeShortcutKeycap(entry.keysLabel)
                  if (entry.customizable && onRebind != null) {
                    TextButton(onClick = {
                      capturingId = entry.id
                      customDraft = entry.keysLabel
                    }) {
                      Text(t("shortcuts.rebind", "Rebind"))
                    }
                  }
                }
              }
              if (capturingId == entry.id && onRebind != null) {
                Row(
                  Modifier
                    .fillMaxWidth()
                    .onPreviewKeyEvent { event ->
                      if (event.type == KeyEventType.KeyDown &&
                        event.key != ComposeKey.CtrlLeft &&
                        event.key != ComposeKey.CtrlRight &&
                        event.key != ComposeKey.ShiftLeft &&
                        event.key != ComposeKey.ShiftRight &&
                        event.key != ComposeKey.AltLeft &&
                        event.key != ComposeKey.AltRight &&
                        event.key != ComposeKey.MetaLeft &&
                        event.key != ComposeKey.MetaRight
                      ) {
                        val captured =
                          formatShortcutChord(
                            ShortcutChord(
                              key = event.key,
                              ctrl = event.isCtrlPressed,
                              alt = event.isAltPressed,
                              shift = event.isShiftPressed,
                              meta = event.isMetaPressed,
                            ),
                          )
                        customDraft = captured
                        onRebind(entry.id, captured)
                        capturingId = null
                        true
                      } else {
                        false
                      }
                    },
                  horizontalArrangement = Arrangement.spacedBy(gap / 4),
                  verticalAlignment = Alignment.CenterVertically,
                ) {
                  val capturePlaceholder = t("shortcuts.capturePrompt", "Press keys or type chord")
                  OutlinedTextField(
                    value = customDraft,
                    onValueChange = { customDraft = it },
                    modifier = Modifier.weight(1f).semantics { contentDescription = capturePlaceholder },
                    singleLine = true,
                    placeholder = { Text(capturePlaceholder) },
                  )
                  Button(
                    onClick = {
                      val cleaned = customDraft.trim()
                      if (cleaned.isNotEmpty()) {
                        onRebind(entry.id, cleaned)
                        capturingId = null
                      }
                    },
                  ) {
                    Text(t("shortcuts.saveBinding", "Save"))
                  }
                }
              }
            }
            HorizontalDivider()
          }
        }
      }
    },
    confirmButton = {
      TextButton(onClick = onDismiss) {
        Text(t("common.close", "Close"))
      }
    },
  )
}

// ---------------------------------------------------------------------------
// 10. Moderation Queue Feature (moderation-queue-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

enum class ModerationItemKind(
  val label: String,
) {
  Post("Post"),
  Comment("Comment"),
  Image("Image"),
  Message("Message"),
  Profile("Profile"),
}

enum class ModerationSeverity(
  val tone: Tone,
) {
  Low(Tone.Info),
  Medium(Tone.Warning),
  High(Tone.Error),
}

enum class ModerationStatus {
  Pending,
  Approved,
  Rejected,
  Escalated,
}

enum class ModerationBulkAction {
  Approve,
  Reject,
  Escalate,
  Mute,
}

data class ModerationItem(
  val id: String,
  val kind: ModerationItemKind,
  val preview: String,
  val reason: String,
  val reportedBy: String? = null,
  val reportedAt: String,
  val severity: ModerationSeverity = ModerationSeverity.Low,
  val status: ModerationStatus = ModerationStatus.Pending,
  val moderatorNote: String? = null,
)

fun moderationSeverityTone(severity: ModerationSeverity?): Tone = severity?.tone ?: Tone.Info

@Composable
fun MoleculeModerationQueue(
  items: List<ModerationItem>,
  onApprove: (id: String, reason: String?) -> Unit,
  onReject: (id: String, reason: String?) -> Unit,
  onEscalate: ((id: String, reason: String?) -> Unit)? = null,
  onMute: ((id: String) -> Unit)? = null,
  onBulkAction: ((action: ModerationBulkAction, ids: List<String>, reason: String?) -> Unit)? = null,
  loading: Boolean = false,
  emptyState: ContentSlot? = null,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  val tabs =
    listOf(
      ModerationStatus.Pending to t("moderation.tab.pending", "Pending"),
      ModerationStatus.Approved to t("moderation.tab.approved", "Approved"),
      ModerationStatus.Rejected to t("moderation.tab.rejected", "Rejected"),
    )
  var activeTabIndex by remember { mutableIntStateOf(0) }
  var selectedIds by remember { mutableStateOf(emptySet<String>()) }
  var actionReason by remember { mutableStateOf("") }

  val activeStatus = tabs[activeTabIndex].first
  val visibleItems = remember(items, activeStatus) { items.filter { it.status == activeStatus } }
  val visibleIds = remember(visibleItems) { visibleItems.map { it.id }.toSet() }
  val activeSelection = remember(selectedIds, visibleIds) { selectedIds.intersect(visibleIds) }

  val triState =
    when {
      visibleIds.isEmpty() || activeSelection.isEmpty() -> ToggleableState.Off
      activeSelection.size == visibleIds.size -> ToggleableState.On
      else -> ToggleableState.Indeterminate
    }

  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
    MoleculeTabs(
      labels =
        tabs.map { (status, label) ->
          val count = items.count { it.status == status }
          "$label ($count)"
        },
      selected = activeTabIndex,
      select = { next ->
        activeTabIndex = next
        selectedIds = emptySet()
      },
    )

    if (loading) {
      Row(
        horizontalArrangement = Arrangement.spacedBy(gap / 2),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        CircularProgressIndicator()
        Text(t("moderation.loading", "Loading moderation queue…"))
      }
      return
    }

    OutlinedTextField(
      value = actionReason,
      onValueChange = { actionReason = it },
      modifier = Modifier.fillMaxWidth(),
      singleLine = true,
      label = { Text(t("moderation.reasonLabel", "Decision reason (optional)")) },
    )

    if (visibleItems.isNotEmpty() && onBulkAction != null) {
      Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(gap / 2),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        TriStateCheckbox(
          state = triState,
          onClick = {
            selectedIds = if (triState == ToggleableState.On) emptySet() else visibleIds
          },
          modifier = Modifier.semantics { contentDescription = "Select all items" },
        )
        Text(
          t("moderation.selectedCount", "{{count}} selected", mapOf("count" to activeSelection.size.toString())),
          style = MaterialTheme.typography.labelLarge,
        )
        val hasSelection = activeSelection.isNotEmpty()
        val reason = actionReason.trim().ifEmpty { null }

        fun triggerBulk(action: ModerationBulkAction) {
          val targets = visibleItems.map { it.id }.filter { it in activeSelection }
          if (targets.isNotEmpty()) {
            onBulkAction(action, targets, reason)
            selectedIds = emptySet()
          }
        }
        TextButton(onClick = { triggerBulk(ModerationBulkAction.Approve) }, enabled = hasSelection) {
          Text(t("moderation.bulk.approve", "Bulk approve"))
        }
        TextButton(onClick = { triggerBulk(ModerationBulkAction.Reject) }, enabled = hasSelection) {
          Text(t("moderation.bulk.reject", "Bulk reject"))
        }
        if (onEscalate != null) {
          TextButton(onClick = { triggerBulk(ModerationBulkAction.Escalate) }, enabled = hasSelection) {
            Text(t("moderation.bulk.escalate", "Bulk escalate"))
          }
        }
        if (onMute != null) {
          TextButton(onClick = { triggerBulk(ModerationBulkAction.Mute) }, enabled = hasSelection) {
            Text(t("moderation.bulk.mute", "Bulk mute"))
          }
        }
      }
    }

    if (visibleItems.isEmpty()) {
      if (emptyState != null) {
        emptyState()
      } else {
        MoleculeEmptyState(
          title = t("moderation.empty", "No items in this queue"),
        )
      }
    } else {
      for (item in visibleItems) {
        val checked = item.id in activeSelection
        MoleculeCard {
          Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(gap / 2),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            if (onBulkAction != null) {
              Checkbox(
                checked = checked,
                onCheckedChange = { isChecked ->
                  selectedIds = if (isChecked) selectedIds + item.id else selectedIds - item.id
                },
                modifier = Modifier.semantics { contentDescription = "Select ${item.id}" },
              )
            }
            MoleculeStatusBadge(item.kind.label, Tone.Neutral)
            MoleculeStatusBadge(item.severity.name, moderationSeverityTone(item.severity), uppercase = true)
            Text(item.reportedAt, style = MaterialTheme.typography.labelSmall)
          }
          Text(item.preview, style = MaterialTheme.typography.bodyLarge)
          Text(
            t("moderation.reasonPrefix", "Reason: {{reason}}", mapOf("reason" to item.reason)),
            style = MaterialTheme.typography.bodySmall,
          )
          item.reportedBy?.let { reporter ->
            Text(
              t("moderation.reportedBy", "Reported by {{user}}", mapOf("user" to reporter)),
              style = MaterialTheme.typography.labelSmall,
            )
          }
          item.moderatorNote?.let { note ->
            Text(note, style = MaterialTheme.typography.bodySmall)
          }
          Row(horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
            val reason = actionReason.trim().ifEmpty { null }
            Button(onClick = { onApprove(item.id, reason) }) {
              Text(t("moderation.approve", "Approve"))
            }
            OutlinedButton(onClick = { onReject(item.id, reason) }) {
              Text(t("moderation.reject", "Reject"))
            }
            if (onEscalate != null) {
              TextButton(onClick = { onEscalate(item.id, reason) }) {
                Text(t("moderation.escalate", "Escalate"))
              }
            }
            if (onMute != null) {
              TextButton(onClick = { onMute(item.id) }) {
                Text(t("moderation.mute", "Mute"))
              }
            }
          }
        }
      }
    }
  }
}
