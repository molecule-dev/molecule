package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import com.google.zxing.*;
import com.google.zxing.common.*;
import com.google.zxing.qrcode.QRCodeReader;
import dev.molecule.TwoFactor.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class TotpTest {
  private static String read(String value) throws Exception {
    assertTrue(value.startsWith("data:image/png;base64,"));
    var bytes = Base64.getDecoder().decode(value.substring(value.indexOf(',') + 1));
    var image = javax.imageio.ImageIO.read(new java.io.ByteArrayInputStream(bytes));
    int w = image.getWidth(), h = image.getHeight();
    var source = new RGBLuminanceSource(w, h, image.getRGB(0, 0, w, h, null, 0, w));
    return new QRCodeReader()
        .decode(
            new BinaryBitmap(new HybridBinarizer(source)),
            Map.of(DecodeHintType.PURE_BARCODE, true))
        .getText();
  }

  @Test
  void publishedTotp() throws Exception {
    var service = new TwoFactor(new BondRegistry());
    service.setProvider(new Totp());
    var key = service.generateSecret();
    assertNotEquals(key, service.generateSecret());
    var node =
        new ProcessBuilder("node", "../reference/totp.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    try (var input = node.outputWriter()) {
      input.write(key);
    }
    var mapper = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    var cases = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    assertEquals(10, cases.path("urls").size());
    for (var row : cases.get("urls")) {
      var actual = service.getUrls(mapper.treeToValue(row.get(0), UrlParams.class));
      var expected = row.get(1);
      assertEquals(expected.get("keyUrl").asText(), actual.keyUrl());
      assertEquals(actual.keyUrl(), read(actual.QRImageUrl()));
      assertEquals(actual.keyUrl(), read(expected.get("QRImageUrl").asText()));
    }
    assertEquals(1772, cases.path("rows").size());
    int i = 0;
    for (var row : cases.get("rows")) {
      var input = mapper.treeToValue(row.get(0), VerifyParams.class);
      var clock = Clock.fixed(Instant.ofEpochMilli(row.get(1).longValue()), ZoneOffset.UTC);
      service.setProvider(new Totp(clock));
      JsonNode actual;
      try {
        actual = mapper.valueToTree(service.verify(input));
      } catch (IllegalArgumentException ex) {
        actual = mapper.createObjectNode().put("error", ex.getMessage());
      }
      assertEquals(row.get(2), mapper.readTree(actual.toString()), "case " + ++i);
    }
  }
}
