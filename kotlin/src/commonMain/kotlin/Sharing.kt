package dev.molecule
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import qrcode.raw.ErrorCorrectionLevel
import qrcode.raw.QRCodeProcessor
import kotlin.math.round

enum class QrCorrection(
  val level: ErrorCorrectionLevel,
) {
  L(ErrorCorrectionLevel.LOW),
  M(ErrorCorrectionLevel.MEDIUM),
  Q(ErrorCorrectionLevel.HIGH),
  H(ErrorCorrectionLevel.VERY_HIGH),
}

data class QrRun(
  val x: Int,
  val y: Int,
  val width: Int,
)

data class QrMatrix(
  val size: Int,
  val runs: List<QrRun>,
)

fun qrMatrix(
  value: String,
  correction: QrCorrection = QrCorrection.M,
  margin: Int = 2,
): QrMatrix {
  require(margin in 0..1024)
  val data = QRCodeProcessor(value, correction.level).encode()
  val runs = mutableListOf<QrRun>()
  for ((row, cells)in data.withIndex()) {
    var x = 0
    while (x < cells.size) {
      if (!cells[x].dark) {
        x++
        continue
      }
      val start = x
      while (x < cells.size && cells[x].dark)x++
      runs.add(QrRun(start + margin, row + margin, x - start))
    }
  }
  return QrMatrix(data.size + margin * 2, runs)
}

@Composable
fun MoleculeQrCode(
  value: String,
  size: Dp = LocalTokens.current.control * 5,
  correction: QrCorrection = QrCorrection.M,
  foreground: Color = MaterialTheme.colorScheme.onSurface,
  background: Color = MaterialTheme.colorScheme.surface,
  margin: Int = 2,
  ariaLabel: String? = null,
  logoSize: Dp = size / 5,
  logo: ContentSlot? = null,
) {
  val qr = remember(value, correction, margin) { qrMatrix(value, correction, margin) }
  val label = ariaLabel ?: t("qrCode.aria.label", "QR code for {{value}}", mapOf("value" to value))
  Box(Modifier.size(size).background(background), contentAlignment = Alignment.Center) {
    Canvas(Modifier.size(size).semantics { contentDescription = label }) {
      val scale = this.size.minDimension / qr.size
      for (run in qr.runs) {
        val x = round(run.x * scale)
        val y = round(run.y * scale)
        val width = round((run.x + run.width) * scale) - x
        val height = round((run.y + 1) * scale) - y
        drawRect(foreground, Offset(x, y), Size(width, height))
      }
    }
    if (logo != null)Box(Modifier.size(logoSize).background(background), contentAlignment = Alignment.Center) { logo() }
  }
}

@Composable
fun MoleculeShareLinkCard(
  url: String,
  clipboard: Clipboard,
  title: String? = null,
  description: String? = null,
  showQr: Boolean = false,
  qr: ContentSlot? = null,
  passwordProtected: Boolean? = null,
  passwordLabel: String = t("shareLinkCard.passwordProtect", "Password protect"),
  onProtectionChange: (Boolean) -> Unit = {},
) {
  MoleculeCard {
    title?.let { Text(it, style = MaterialTheme.typography.titleLarge) }
    description?.let { Text(it) }
    MoleculeCopyLinkField(url, clipboard, label = t("shareLinkCard.aria.url", "Share link"))
    if (showQr) {
      if (qr != null)qr() else MoleculeQrCode(url)
    }
    if (passwordProtected != null) {
      Row(verticalAlignment = Alignment.CenterVertically) {
        Text(passwordLabel, Modifier.weight(1f))
        Switch(passwordProtected, onProtectionChange, Modifier.semantics { contentDescription = passwordLabel })
      }
    }
  }
}

class SecretItem(
  val key: String,
  val value: String,
  val description: String? = null,
  val version: String? = null,
  val daysUntilRotation: Int? = null,
  val lastRotatedAt: String? = null,
)

@Composable
fun MoleculeSecretRow(
  secret: SecretItem,
  clipboard: Clipboard,
  onRotate: ((SecretItem) -> Unit)? = null,
  onDelete: ((SecretItem) -> Unit)? = null,
  maskChar: String = "•",
) {
  var revealed by remember(secret.key, secret.value) { mutableStateOf(false) }
  MoleculeCard {
    Text(secret.key, style = MaterialTheme.typography.titleMedium)
    secret.description?.let { Text(it) }
    Text(
      if (revealed)secret.value else maskChar.repeat(secret.value.length.coerceIn(8, 24)),
      style = MaterialTheme.typography.bodyMedium.copy(fontFamily = moleculeFont(FontRole.Mono)),
    )
    secret.version?.let { Text("v" + it) }
    secret.daysUntilRotation?.let { days ->
      if (days < 0) {
        Text(t("secretRow.expired", "Expired"), color = MaterialTheme.colorScheme.error)
      } else {
        Text(t("secretRow.rotateIn", "Rotate in {{days}}d", mapOf("days" to days.toString())))
      }
    }
    secret.lastRotatedAt?.let { Text(t("secretRow.lastRotated", "Last rotated") + " " + it) }
    FlowRow {
      TextButton({ revealed = !revealed }) { Text(if (revealed)t("secretRow.hide", "Hide")else t("secretRow.show", "Show")) }
      CopyAction(secret.value, clipboard, "secretRow", 1500, {}, {})
      onRotate?.let { TextButton({ it(secret) }) { Text(t("secretRow.rotate", "Rotate")) } }
      onDelete?.let { TextButton({ it(secret) }) { Text(t("secretRow.delete", "Delete")) } }
    }
  }
}
