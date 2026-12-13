package dev.molecule
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class QrTest {
  @Test fun independentlyDecodesEveryLevelAndMultibyteContent() {
    for (correction in QrCorrection.entries) {
      for (text in listOf("10532", "https://example.org/share?key=one", "東京 café")) {
        val qr = qrMatrix(text, correction, 4)
        val width = qr.size * 6
        val raster = IntArray(width * width) { -1 }
        for (run in qr.runs) {
          for (row in run.y * 6 until (run.y + 1) * 6) {
            raster.fill(0, row * width + run.x * 6, row * width + (run.x + run.width) * 6)
          }
        }
        val source = RGBLuminanceSource(width, width, raster)
        val decoded = QRCodeReader().decode(BinaryBitmap(HybridBinarizer(source)), mapOf(DecodeHintType.CHARACTER_SET to "UTF-8"))
        assertEquals(text, decoded.text)
        assertEquals(correction.name, decoded.resultMetadata[com.google.zxing.ResultMetadataType.ERROR_CORRECTION_LEVEL])
      }
    }
    assertFailsWith<IllegalArgumentException> { qrMatrix("invalid", margin = -1) }
  }
}
