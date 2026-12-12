package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.google.zxing.*;
import com.google.zxing.common.*;
import com.google.zxing.qrcode.QRCodeReader;
import java.awt.image.BufferedImage;
import java.io.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class QrCodeTest {
  private static BufferedImage image(byte[] bytes) throws IOException {
    return javax.imageio.ImageIO.read(new ByteArrayInputStream(bytes));
  }

  private static int[] rgb(BufferedImage image) {
    return image.getRGB(0, 0, image.getWidth(), image.getHeight(), null, 0, image.getWidth());
  }

  private static String decode(byte[] bytes) throws Exception {
    var img = image(bytes);
    return new QRCodeReader()
        .decode(
            new BinaryBitmap(
                new HybridBinarizer(
                    new RGBLuminanceSource(img.getWidth(), img.getHeight(), rgb(img)))),
            Map.of(DecodeHintType.PURE_BARCODE, true))
        .getText();
  }

  @Test
  void publishedQr() throws Exception {
    var process =
        new ProcessBuilder("node", "../reference/qr.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var rows = mapper.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
    var qr = new QrCode();
    assertEquals(16, rows.get("render").size());
    for (var row : rows.get("render")) {
      var values = row.get("modules");
      var bits = new BitMatrix(values.size());
      for (int y = 0; y < values.size(); y++)
        for (int x = 0; x < values.size(); x++)
          if (values.get(y).get(x).asBoolean()) bits.set(x, y);
      var matrix = new QrCode.Matrix(2, bits);
      assertEquals(row.get("path").asText(), qr.buildSvgPath(matrix));
      assertEquals(row.get("svg").asText(), qr.renderSvg(matrix, 239, "#132", "#fed"));
      var expected = row.get("png").binaryValue();
      assertArrayEquals(
          rgb(image(expected)), rgb(image(qr.renderPng(matrix, 239, "#132", "#fed"))));
      String value = row.get("value").asText();
      assertEquals(value, decode(expected));
      assertEquals(
          value,
          decode(
              qr.generateQrCode(
                  value,
                  new QrCode.Options(
                      QrCode.Format.png, 239, row.get("level").asText(), 2, "#132", "#fed"))));
    }
    assertEquals(30, rows.get("responses").size());
    for (var row : rows.get("responses")) {
      var expected = row.get("response");
      var result = qr.handle(row.get("value").asText(), Broker.fields(row.get("query")));
      assertEquals(expected.get("status").asInt(), result.status());
      if (result.status() == 400)
        assertEquals(expected.get("body"), mapper.readTree(result.body()));
      else {
        assertEquals(expected.path("type").asText(), result.headers().get("Content-Type"));
        if (expected.path("type").asText().equals("image/png")) {
          assertEquals("" + result.body().length, result.headers().get("Content-Length"));
          assertEquals(row.get("value").asText().replace("%2F", "/"), decode(result.body()));
        } else assertTrue(result.body().length > 0);
      }
    }
  }
}
