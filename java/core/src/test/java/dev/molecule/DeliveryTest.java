package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.molecule.PushNotifications.*;
import dev.molecule.Webhook.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class DeliveryTest {
  final ObjectMapper mapper = new ObjectMapper();
  final List<Object> rows = new ArrayList<>();
  final List<Object> events = new ArrayList<>();
  final BondRegistry registry = new BondRegistry();
  final CaptureDelivery capture = new CaptureDelivery(registry);
  final Webhook.Provider delegate =
      new Webhook.Provider() {
        public WebhookRegistration register(
            String url, List<String> events, WebhookOptions options) {
          return new WebhookRegistration(
              "hook", url, events, options.secret(), true, Instant.now());
        }

        public void unregister(String id) {
          rows.add(id);
        }

        public List<WebhookRegistration> list() {
          return List.of();
        }

        public List<WebhookDelivery> getDeliveryLog(String id, PaginationOptions opt) {
          rows.add(List.of(id, opt));
          return List.of();
        }

        public WebhookDeliveryResult retry(String id) {
          return new WebhookDeliveryResult("hook", id, 202d, true, 3d);
        }

        public List<WebhookDeliveryResult> dispatch(String event, Object body) {
          if (event.equals("fail")) throw new IllegalStateException("rejected");
          return List.of(retry("delivery"));
        }
      };
  final PushNotifications.Provider transport =
      new PushTest.Web() {
        @Override
        public void configure(VapidConfig config) {
          rows.add(config.email());
          key = "pub";
        }

        @Override
        public Optional<String> fetchPublicKey() {
          return Optional.of("fetched");
        }

        @Override
        public VapidKeys generateVapidKeys() {
          return new VapidKeys("pub", "example");
        }

        @Override
        public Result send(Subscription s, Payload p, Options o) {
          if (s.endpoint().equals("fail")) throw new IllegalStateException("rejected");
          return new Result(202, Map.of(), "ok");
        }
      };

  @Test
  void publishedDelivery() throws Exception {
    new Activity(registry)
        .setSink(
            event -> {
              UUID.fromString(event.id());
              Instant.parse(event.timestamp());
              ObjectNode row = mapper.valueToTree(event);
              if (event.type() == Activity.Type.webhook
                  && event.status() == Activity.Status.captured)
                assertEquals("captured-" + event.id(), row.at("/result/0/webhookId").asText());
              row.remove(List.of("id", "timestamp"));
              events.add(row);
            });
    for (var p : List.of(capture.webhook(null), capture.webhook(delegate))) {
      var reg =
          p.register(
              "https://example.invalid", List.of("ok"), new WebhookOptions("abc", null, null));
      assertNotNull(reg.createdAt());
      rows.add(
          Map.of(
              "id",
              reg.id(),
              "url",
              reg.url(),
              "events",
              reg.events(),
              "secret",
              reg.secret(),
              "active",
              reg.active()));
      p.unregister("hook");
      var list = p.list();
      var log = p.getDeliveryLog("hook", new PaginationOptions(5d, 2d));
      rows.add(list);
      rows.add(log);
      rows.add(p.retry("again"));
      for (var event : List.of("ok", "fail"))
        try {
          rows.add(p.dispatch(event, Map.of("x", 2)));
        } catch (IllegalStateException e) {
          rows.add(e.getMessage());
        }
    }
    for (var p : List.of(capture.push(null, "fixture"), capture.push(transport, "fixture"))) {
      p.configure(new VapidConfig("mail", null, null));
      rows.add(p.getPublicKey().orElseThrow());
      rows.add(p.fetchPublicKey().orElseThrow());
      try {
        rows.add(p.generateVapidKeys());
      } catch (IllegalStateException e) {
        rows.add(e.getMessage());
      }
      var subs =
          List.of("a", "fail", "b").stream()
              .map(s -> new Subscription(s, new Keys("key", "auth")))
              .toList();
      var payload = new Payload("Hello", Map.of("badge", "icon"));
      rows.add(p.send(subs.getFirst(), payload, null));
      for (var row : p.sendMany(subs, payload, new Options(42, "low", "news")))
        rows.add(
            List.of(
                row.subscription(), row.error() == null ? row.result() : row.error().getMessage()));
    }
    var process =
        new ProcessBuilder("node", "../reference/delivery.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var expected = mapper.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
    var actual =
        mapper.readTree(
            mapper
                .writeValueAsString(Map.of("rows", rows, "events", events))
                .replaceAll("captured-[a-f0-9-]{36}", "captured"));
    assertTrue(
        expected.equals(
            (a, b) ->
                a.isNumber() && b.isNumber()
                    ? a.decimalValue().compareTo(b.decimalValue())
                    : a.equals(b) ? 0 : 1,
            actual),
        () -> "expected " + expected + "\nactual " + actual);
  }
}
