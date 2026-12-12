package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class PaymentCaptureTest {
  private static class Time extends Clock {
    long now;

    public Instant instant() {
      return Instant.ofEpochMilli(now);
    }

    public ZoneId getZone() {
      return ZoneOffset.UTC;
    }

    public Clock withZone(ZoneId zone) {
      return Clock.fixed(instant(), zone);
    }
  }

  @Test
  void checkoutLifecycle() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/payments.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock = new Time();
    var prices =
        json.convertValue(
            data.get("catalog"), new TypeReference<Map<String, PaymentCapture.Price>>() {});
    assertEquals(8, data.get("runs").size());
    int total = 0;
    for (var run : data.get("runs")) {
      var provider =
          new PaymentCapture(
              prices,
              clock,
              "stripe",
              new Payments(Map.of("APP_ORIGIN", "https://app.example.test")),
              run.get("auto").asBoolean(),
              true);
      var billing = provider.billing();
      for (var row : run.get("rows")) {
        total++;
        clock.now = row.get("now").asLong();
        var a = row.get("args");
        var first = a.path(0);
        var id = first.asText();
        var user = first.path("userId").asText();
        try {
          Object result =
              switch (row.get("method").asText()) {
                case "cancelSubscription" -> billing.cancel().cancelSubscription(user);
                case "createPortalSession" -> {
                  var url =
                      billing
                          .portal()
                          .createPortalSession(user, first.path("returnUrl").asText(null));
                  yield url == null
                      ? null
                      : Map.of(
                          "id", provider.getCaptured().portalSessions().getLast().id(), "url", url);
                }
                case "updateSubscription" -> {
                  var update =
                      provider.updateSubscription(
                          user,
                          first.get("newProductId").asText(),
                          first.get("quantity").asDouble());
                  var out = new HashMap<String, Object>();
                  out.put("updated", update.updated());
                  if (update.checkoutUrl() != null) out.put("checkoutUrl", update.checkoutUrl());
                  if (update.subscription() != null) out.put("subscription", update.subscription());
                  yield out;
                }
                case "completeCheckout" ->
                    provider.completeCheckout(id, "declined".equals(a.at("/1/outcome").asText()));
                case "verifySubscription" -> provider.verifySubscription(id);
                case "failRenewal" -> provider.failRenewal(id);
                case "renewSubscription" -> provider.renewSubscription(id);
                case "refund" ->
                    provider.refund(
                        first.get("subscriptionId").asText(),
                        first.has("amount") ? first.get("amount").asLong() : null,
                        first.get("reason").asText(),
                        first.get("cancelSubscription").asBoolean());
                case "createSetupIntent" ->
                    provider.createSetupIntent(
                        first.path("customerId").asText(null),
                        first.has("metadata")
                            ? json.convertValue(
                                first.get("metadata"), new TypeReference<Map<String, String>>() {})
                            : null);
                case "confirmSetupIntent" ->
                    provider.confirmSetupIntent(
                        id, json.treeToValue(a.get(1), PaymentCapture.Card.class));
                case "getPaymentMethod" -> provider.getPaymentMethod(id);
                case "detachPaymentMethod" -> provider.detachPaymentMethod(id);
                case "clear" -> {
                  provider.clear();
                  yield null;
                }
                default -> throw new AssertionError();
              };
          assertFalse(row.has("error"), row::toString);
          if (row.has("value"))
            assertEquals(row.get("value"), json.readTree(json.writeValueAsBytes(result)));
          else assertNull(result);
        } catch (PaymentCapture.CaptureError e) {
          assertEquals(row.path("error").asText(), e.getMessage());
          assertEquals(row.path("key").asText(), e.errorKey);
          assertEquals(row.path("status").asInt(), e.statusCode);
        }
        assertEquals(
            row.get("snapshot"), json.readTree(json.writeValueAsBytes(provider.getCaptured())));
      }
    }
    assertTrue(total > 360);
  }
}
