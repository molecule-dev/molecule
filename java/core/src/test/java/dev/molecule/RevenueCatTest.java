package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class RevenueCatTest {
  @Test
  void publishedReceipts() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/revenuecat.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock = Clock.fixed(Instant.ofEpochMilli(data.get("now").asLong()), ZoneOffset.UTC);
    var registry = new BondRegistry();
    var rc =
        new RevenueCat(
            registry,
            Map.of(
                "REVENUECAT_SECRET_API_KEY",
                "demo-only",
                "REVENUECAT_WEBHOOK_AUTHORIZATION",
                "test",
                "REVENUECAT_WEBHOOK_SIGNING_SECRET",
                "test signing"),
            clock);
    assertEquals(128, data.get("cases").size());
    for (var row : data.get("cases")) {
      var calls = new java.util.concurrent.atomic.AtomicInteger();
      new Http(registry)
          .setClient(
              (url, options) -> {
                calls.incrementAndGet();
                assertEquals(row.get("url").asText(), url);
                assertEquals(row.get("method").asText(), options.get("method"));
                assertEquals(row.get("headers"), json.valueToTree(options.get("headers")));
                assertEquals("manual", options.get("redirect"));
                return new Http.Response(
                    row.get("status").asInt(),
                    "",
                    Map.of(),
                    row.get("body"),
                    new Http.Request(url));
              });
      var s = row.get("s");
      String id = row.get("identifier").asText();
      assertEquals(
          row.get("match"),
          json.valueToTree(RevenueCat.findSubscription(row.get("subscriber"), id)));
      assertEquals(
          row.get("latest"),
          json.valueToTree(RevenueCat.getLatestSubscription(row.get("subscriber"))));
      assertEquals(
          row.get("normalized"),
          json.readTree(json.writeValueAsBytes(rc.normalizeSubscription("basic", s))));
      assertEquals(
          row.get("result"), json.valueToTree(rc.verifyReceipt(row.get("receipt").asText(), id)));
      assertEquals(1, calls.get());
    }
    assertEquals(190, data.get("events").size());
    for (var row : data.get("events")) {
      var raw = row.get("rawBody").asText().getBytes(java.nio.charset.StandardCharsets.UTF_8);
      var headers =
          json.convertValue(row.get("headers"), new TypeReference<Map<String, String>>() {});
      var body = json.readTree(raw);
      var event = body.get("event");
      assertEquals(row.get("type").asText(), RevenueCat.mapEventType(event));
      assertEquals(row.get("status").asText(), rc.mapEventStatus(event));
      assertEquals(row.get("parsed"), json.valueToTree(rc.parseWebhookEvent(body)));
      assertEquals(row.get("result"), json.valueToTree(rc.handleWebhookEvent(raw, headers)));
      assertNull(rc.handleWebhookEvent(Arrays.copyOf(raw, raw.length - 1), headers));
    }
    var none = new RevenueCat(registry, Map.of(), clock);
    assertThrows(Secrets.NotConfigured.class, () -> none.verifyReceipt("test", "test"));
    assertNull(none.handleWebhookEvent(new byte[0], Map.of()));
  }
}
