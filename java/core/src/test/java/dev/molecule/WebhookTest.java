package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Webhook.*;
import java.util.*;
import java.util.concurrent.*;
import org.junit.jupiter.api.*;

@Timeout(30)
class WebhookTest {
  @Test
  void publishedDelivery() throws Exception {
    var process =
        new ProcessBuilder("node", "../reference/webhook.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var cases = json.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
    assertEquals(48, cases.size());
    for (var row : cases) {
      var queue = row.get("queue").asBoolean();
      var calls = json.createArrayNode();
      var keys = new HashSet<String>();
      var config =
          new WebhookDeliveryService.Config(
              queue,
              queue ? 5 : 3,
              queue ? 1 : 2,
              2,
              1,
              30000,
              row.get("signatureHeader").asText());
      try (var provider =
          new WebhookDeliveryService(
              config,
              (url, h, b, t) -> {
                assertEquals(30000, t);
                var headers = new HashMap<>(h);
                if (h.containsKey("x-webhook-delivery-id"))
                  keys.add(headers.put("x-webhook-delivery-id", "id"));
                int status =
                    switch (url.encodedPath()) {
                      case "/ok" -> 204;
                      case "/sometimes" -> calls.size() >= 2 ? 201 : 503;
                      case "/redirect" -> 302;
                      default -> 503;
                    };
                calls
                    .addObject()
                    .put("body", new String(b, java.nio.charset.StandardCharsets.UTF_8))
                    .set("headers", json.valueToTree(headers));
                return status;
              })) {
        var options = json.treeToValue(row.get("options"), WebhookOptions.class);
        var r = provider.register(row.get("url").asText(), List.of("save", "delete"), options);
        assertEquals(List.of(r), provider.list());
        var payload = row.get("payload");
        assertEquals(row.get("ignored"), json.valueToTree(provider.dispatch("other", payload)));
        var results = provider.dispatch("save", payload);
        assertEquals(1, results.size());
        var first = results.getFirst();
        waitFor(provider, first);
        Thread.sleep(5);
        var retry = provider.retry(first.deliveryId());
        assertNotEquals(first.deliveryId(), retry.deliveryId());
        var log = waitFor(provider, retry);
        assertEquals(row.get("result").asDouble(), first.status());
        assertEquals(row.get("retry").asDouble(), retry.status());
        for (var result : List.of(first, retry)) {
          assertEquals(result.status() >= 200 && result.status() < 300, result.success());
          assertEquals(r.id(), result.webhookId());
          assertTrue(result.duration() >= 0);
          if (queue) assertEquals(0.0, result.duration());
        }
        assertEquals(row.get("calls"), calls);
        assertEquals(row.get("keys").asInt(), keys.size());
        assertEquals(
            row.get("statuses"),
            json.valueToTree(log.stream().map(d -> d.status().intValue()).toList()));
        for (var d : log) {
          assertEquals("save", d.event());
          assertEquals(payload, d.payload());
          assertEquals(r.id(), d.webhookId());
          if (queue) assertNull(d.deliveryKey());
          else {
            assertNotNull(d.deliveryKey());
            if (!keys.isEmpty()) assertTrue(keys.contains(d.deliveryKey()));
          }
        }
        assertEquals(
            row.get("page"),
            json.valueToTree(
                provider.getDeliveryLog(r.id(), new PaginationOptions(2d, 1d)).stream()
                    .map(d -> d.status().intValue())
                    .toList()));
        provider.unregister(r.id());
        assertTrue(provider.list().isEmpty());
        int n = 0;
        for (Runnable action :
            List.<Runnable>of(
                () -> provider.retry("none"),
                () -> provider.unregister("none"),
                () -> provider.retry(first.deliveryId()))) {
          assertEquals(
              row.get("errors").get(n++).asText(),
              assertThrows(IllegalArgumentException.class, action::run)
                  .getMessage()
                  .replace(r.id(), "hook"));
        }
      }
    }
  }

  private List<WebhookDelivery> waitFor(Webhook.Provider p, WebhookDeliveryResult r)
      throws InterruptedException {
    for (int i = 0; i < 200; i++) {
      var log = p.getDeliveryLog(r.webhookId(), null);
      if (log.stream().anyMatch(d -> d.id().equals(r.deliveryId()))) return log;
      Thread.sleep(5);
    }
    throw new AssertionError("Missing webhook delivery");
  }

  @Test
  void queueLimit() throws Exception {
    var gate = new CountDownLatch(1);
    var started = new CountDownLatch(2);
    var calls = new CopyOnWriteArrayList<String>();
    try (var p =
        new WebhookDeliveryService(
            new WebhookDeliveryService.Config(true, 0, 1, 1, 2, 5000, "signature"),
            (url, h, b, t) -> {
              calls.add(url.encodedPath());
              started.countDown();
              try {
                gate.await();
              } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return 0;
              }
              return 204;
            })) {
      for (int i = 0; i < 10; i++) p.register("https://example.test/" + i, List.of("go"), null);
      var accepted = p.dispatch("go", "x");
      assertTrue(started.await(5, TimeUnit.SECONDS));
      assertEquals(Set.of("/0", "/1"), Set.copyOf(calls));
      p.unregister(accepted.getLast().webhookId());
      gate.countDown();
      for (var r : accepted)
        assertEquals(r == accepted.getLast() ? 0d : 204d, waitFor(p, r).getFirst().status());
      assertEquals(9, calls.size());
    }
  }
}
