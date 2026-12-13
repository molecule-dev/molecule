@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import kotlin.math.abs
import kotlin.math.roundToLong
import kotlin.time.Instant

data class ExifData(
  val make: String? = null,
  val model: String? = null,
  val lensModel: String? = null,
  val fNumber: Double? = null,
  val exposureTime: Double? = null,
  val iso: Double? = null,
  val focalLength: Double? = null,
  val focalLength35mm: Double? = null,
  val dateTimeOriginal: Instant? = null,
  val gpsLatitude: Double? = null,
  val gpsLongitude: Double? = null,
  val software: String? = null,
  val copyright: String? = null,
  val orientation: Int? = null,
) {
  val camera: String get() {
    val brand = make.orEmpty().trim()
    val device = model.orEmpty().trim()
    return if (device.startsWith(brand, true)) device else "$brand $device".trim()
  }

  fun coordinates(): Pair<String, String>? {
    val lat = gpsLatitude?.takeIf { it.isFinite() } ?: return null
    val lon = gpsLongitude?.takeIf { it.isFinite() } ?: return null

    fun decimal(n: Double): String {
      val value = (abs(n) * 1000000).roundToLong()
      val prefix = if (n < 0) "-" else ""
      return "$prefix${value / 1000000}.${(value % 1000000).toString().padStart(6,'0')}"
    }

    fun dms(
      n: Double,
      direction: String,
    ): String {
      val degrees = abs(n).toLong()
      val minutes = (abs(n) - degrees) * 60
      val seconds = ((minutes - minutes.toLong()) * 6000).roundToLong()
      val fraction = (seconds % 100).toString().padStart(2, '0')
      return "$degrees° ${minutes.toLong()}' ${seconds / 100}.$fraction\" $direction"
    }
    val latitude = dms(lat, if (lat < 0) "S" else "N")
    val longitude = dms(lon, if (lon < 0) "W" else "E")
    val x = decimal(lat)
    val y = decimal(lon)
    return "$latitude, $longitude" to "https://www.openstreetmap.org/?mlat=$x&mlon=$y#map=15/$x/$y"
  }
}

private fun Double?.measurement() = this?.takeIf { it.isFinite() && it > 0 }

private fun Double.decimalDigit(): String {
  val value = (this * 10).roundToLong()
  return if (value % 10 == 0L) (value / 10).toString() else "${value / 10}.${value % 10}"
}

@Composable
fun MoleculeExifPanel(
  exif: ExifData,
  compact: Boolean = false,
  showGps: Boolean = true,
  heading: String? = null,
  openMap: ((String) -> Unit)? = null,
) {
  val gap = LocalTokens.current.gap
  val uri = LocalUriHandler.current
  val label = t("exifPanel.aria.region", "EXIF metadata")
  val language = LocalStrings.current.language

  @Composable
  fun format(
    key: String,
    fallback: String,
    value: String,
  ) = t("exifPanel.value." + key, fallback, mapOf("value" to value))
  val aperture = exif.fNumber.measurement()?.let { format("aperture", "f/{{value}}", it.decimalDigit()) }
  val shutter =
    exif.exposureTime.measurement()?.let {
      val exposure = if (it >= 1) it.decimalDigit() else "1/${(1 / it).roundToLong()}"
      format("shutter", "{{value}} s", exposure)
    }
  val iso = exif.iso.measurement()?.let { format("iso", "ISO {{value}}", it.roundToLong().toString()) }

  @Composable
  fun focal(value: Double?) = value.measurement()?.let { format("focalLength", "{{value}} mm", it.decimalDigit()) }

  @Composable
  fun field(
    key: String,
    fallback: String,
    value: String?,
    onClick: (() -> Unit)? = null,
  ) {
    if (value.isNullOrBlank()) return
    Column {
      Text(
        t("exifPanel." + key, fallback),
        style = if (compact) MaterialTheme.typography.labelSmall else MaterialTheme.typography.labelMedium,
      )
      val style = if (compact) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium
      if (onClick == null) Text(value.trim(), style = style) else TextButton(onClick) { Text(value, style = style) }
    }
  }
  Column(Modifier.semantics { contentDescription = label }, verticalArrangement = Arrangement.spacedBy(if (compact) gap / 2 else gap)) {
    Text(t("exifPanel.eyebrow", "Frame metadata"), style = MaterialTheme.typography.labelSmall)
    Text(heading ?: t("exifPanel.heading", "EXIF"), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
    field("camera", "Camera", exif.camera)
    field("lens", "Lens", exif.lensModel)
    val exposure = listOfNotNull(aperture, shutter, iso, focal(exif.focalLength)).joinToString(" · ")
    field("exposure", "Exposure", exposure)
    field("focalLength35mm", "35 mm equivalent", focal(exif.focalLength35mm))
    if (showGps) {
      exif.coordinates()?.let { (text, link) ->
        field("gps", "GPS", text) { if (openMap != null) openMap(link) else uri.openUri(link) }
      }
    }
    field("timestamp", "Captured", exif.dateTimeOriginal?.let { localTimestamp(it.toEpochMilliseconds().toDouble(), language) })
    field("software", "Software", exif.software)
    field("copyright", "Copyright", exif.copyright)
  }
}
