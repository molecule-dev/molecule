package dev.molecule

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlin.math.PI
import kotlin.math.asinh
import kotlin.math.atan
import kotlin.math.log2
import kotlin.math.pow
import kotlin.math.round
import kotlin.math.sinh
import kotlin.math.tan

data class GeoPoint(
  val latitude: Double,
  val longitude: Double,
) {
  init {
    require(latitude in -90.0..90.0 && longitude in -180.0..180.0)
  }

  internal val x get() = (longitude + 180) / 360
  internal val y get() = (1 - asinh(tan(latitude.coerceIn(-85.05112878, 85.05112878) * PI / 180)) / PI) / 2
}

data class Marker(
  val point: GeoPoint,
  val title: String,
)

data class Viewport(
  val center: GeoPoint,
  val zoom: Double,
) {
  init {
    require(zoom in 0.0..22.0)
  }

  private val scale get() = 256 * 2.0.pow(zoom)

  fun project(point: GeoPoint): Offset {
    val delta = point.x - center.x
    return Offset(((delta - round(delta)) * scale).toFloat(), ((point.y - center.y) * scale).toFloat())
  }

  fun unproject(offset: Offset): GeoPoint {
    val x = center.x + offset.x / scale
    val y = (center.y + offset.y / scale).coerceIn(0.0, 1.0)
    return GeoPoint(atan(sinh(PI * (1 - 2 * y))) * 180 / PI, (x - kotlin.math.floor(x)) * 360 - 180)
  }
}

/** Interactive vector map in Web Mercator, with caller-supplied geographic paths. */
@Composable
fun MoleculeMap(
  viewport: Viewport,
  paths: List<List<GeoPoint>>,
  markers: List<Marker>,
  onViewport: (Viewport) -> Unit,
  onMarker: (Marker) -> Unit,
) {
  val tokens = LocalTokens.current
  val scheme = MaterialTheme.colorScheme
  val current by rememberUpdatedState(viewport)
  val update by rememberUpdatedState(onViewport)
  val select by rememberUpdatedState(onMarker)
  Canvas(
    Modifier
      .fillMaxWidth()
      .height(tokens.control * 4)
      .semantics { contentDescription = markers.joinToString { it.title } }
      .pointerInput(Unit) {
        detectTransformGestures { centroid, pan, scale, _ ->
          val anchor = centroid - Offset(size.width / 2f, size.height / 2f)
          val target = current.copy(zoom = (current.zoom + log2(scale.toDouble())).coerceIn(0.0, 22.0))
          val fixed = current.unproject(anchor)
          update(target.copy(center = target.unproject(target.project(fixed) - anchor - pan)))
        }
      }.pointerInput(markers) {
        detectTapGestures { tap ->
          val relative = tap - Offset(size.width / 2f, size.height / 2f)

          fun distance(marker: Marker) = (current.project(marker.point) - relative).getDistance()
          markers.minByOrNull(::distance)?.takeIf { distance(it) <= tokens.gap.toPx() }?.let(select)
        }
      },
  ) {
    drawRect(scheme.surfaceVariant)
    val unit = tokens.gap.toPx()
    paths.forEach { path ->
      path.zipWithNext { a, b -> drawLine(scheme.secondary, center + viewport.project(a), center + viewport.project(b), unit / 6) }
    }
    markers.forEach { marker -> drawCircle(scheme.primary, unit / 2, center + viewport.project(marker.point)) }
  }
}
