package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.time.*;
import org.junit.jupiter.api.Test;

class PaymentEventsTest {
  @Test
  void signedEvents() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/payment-events.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock = Clock.fixed(Instant.ofEpochMilli(data.get("now").asLong()), ZoneOffset.UTC);
    String secret = data.get("secret").asText();
    assertEquals(2000, data.get("rows").size());
    for (var row : data.get("rows")) {
      var payload = row.get("payload").asText();
      var signed = PaymentEvents.signCaptureWebhookPayload(payload, secret, row.get("ts").asLong());
      assertEquals(row.get("signed").asText(), signed);
      assertTrue(PaymentEvents.handleWebhookEvent(payload + " ", signed, secret, clock).isEmpty());
      var result =
          PaymentEvents.handleWebhookEvent(
              payload, row.path("signature").asText(null), secret, clock);
      assertEquals(row.get("event"), json.valueToTree(result.orElse(null)));
    }
  }
}
