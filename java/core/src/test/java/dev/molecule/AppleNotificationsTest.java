package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.io.ByteArrayInputStream;
import java.security.cert.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class AppleNotificationsTest {
  @Test
  void signedNotifications() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/signed-purchase.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock = Clock.fixed(Instant.ofEpochMilli(data.get("now").asLong()), ZoneOffset.UTC);
    var root =
        (X509Certificate)
            CertificateFactory.getInstance("X.509")
                .generateCertificate(
                    new ByteArrayInputStream(
                        Base64.getDecoder().decode(data.get("root").asText())));
    var sut = new AppleNotifications("app.test", false, clock, root);
    var production = new AppleNotifications("app.test", false, clock);
    assertEquals(10, data.get("tokens").size());
    int accepted = 0;
    for (var row : data.get("tokens")) {
      var token = row.get("token").asText();
      if (row.get("accepted").asBoolean()) {
        accepted++;
        assertEquals("pro", sut.decodeAndVerifyJWS(token).get("productId").asText());
      } else
        assertThrows(
            java.security.GeneralSecurityException.class, () -> sut.decodeAndVerifyJWS(token));
      assertThrows(
          java.security.GeneralSecurityException.class, () -> production.decodeAndVerifyJWS(token));
    }
    assertEquals(2, accepted);
    assertEquals(96, data.get("transactions").size());
    int parsed = 0;
    for (var row : data.get("transactions")) {
      var token = row.get("token").asText();
      var event = sut.parseV2Notification(token);
      assertEquals(row.get("result"), json.valueToTree(event));
      if (event != null) parsed++;
      assertNull(production.parseV2Notification(token));
    }
    assertTrue(parsed > 10);
  }
}
