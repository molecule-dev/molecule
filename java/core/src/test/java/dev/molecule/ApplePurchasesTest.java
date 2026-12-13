package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class ApplePurchasesTest {
  @Test
  void publishedAppStore() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/app-store.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock = Clock.fixed(Instant.ofEpochMilli(data.get("now").asLong()), ZoneOffset.UTC);
    assertEquals(192, data.get("rows").size());
    for (int i = 0; i < 15; i++)
      assertEquals(
          data.get("statuses").get(i).asText(), ApplePurchases.describeAppleStatus(21000 + i));
    for (var row : data.get("rows")) {
      var registry = new BondRegistry();
      var sut =
          new ApplePurchases(
              registry,
              Map.of(
                  "APPLE_SHARED_SECRET",
                  "demo only",
                  "APPLE_IAP_BUNDLE_ID",
                  "demo.test",
                  "APPLE_ALLOW_SANDBOX_RECEIPTS",
                  row.get("allow").asText()),
              clock);
      var calls = new java.util.concurrent.atomic.AtomicInteger();
      new Http(registry)
          .setClient(
              (url, options) -> {
                var request = row.get("requests").get(calls.getAndIncrement());
                assertEquals(request.get("url").asText(), url);
                assertEquals("POST", options.get("method"));
                assertEquals(request.get("body"), json.valueToTree(options.get("body")));
                assertEquals("manual", options.get("redirect"));
                return new Http.Response(
                    200,
                    "OK",
                    Map.of(),
                    row.get(url.contains("sandbox") ? "body" : "initial"),
                    new Http.Request(url));
              });
      assertEquals(
          row.get("normalized"),
          json.readTree(
              json.writeValueAsBytes(sut.normalizeSubscription(row.get("s"), row.get("body")))));
      assertEquals(row.get("latest"), ApplePurchases.getLatestSubscription(row.get("body")));
      assertEquals(
          row.get("receipt"),
          json.valueToTree(sut.verifyReceipt("test", row.get("product").asText())));
      assertEquals(
          row.get("result"), json.valueToTree(sut.parseNotification(row.get("notification"))));
      assertEquals(row.get("requests").size(), calls.get());
    }
  }
}
