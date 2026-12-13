package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.sun.net.httpserver.HttpServer;
import dev.molecule.Notifications.*;
import java.net.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import org.junit.jupiter.api.Test;

class NotificationsTest {
  @Test
  void publishedDelivery() throws Exception {
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    var requests = new ConcurrentHashMap<String, List<List<String>>>();
    server.createContext(
        "/",
        exchange -> {
          try (exchange) {
            var headers = exchange.getRequestHeaders();
            var path = exchange.getRequestURI().getPath();
            requests
                .computeIfAbsent(path, k -> new CopyOnWriteArrayList<>())
                .add(
                    List.of(
                        exchange.getRequestMethod(),
                        headers.getFirst("Content-Type"),
                        Objects.toString(headers.getFirst("X-Signature-256"), ""),
                        new String(exchange.getRequestBody().readAllBytes(), UTF_8)));
            exchange.sendResponseHeaders(path.equals("/webhook") ? 429 : 204, -1);
          }
        });
    server.start();
    try {
      var base = "http://127.0.0.1:" + server.getAddress().getPort();
      var node =
          new ProcessBuilder("node", "../reference/notifications.mjs", base)
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var mapper = new ObjectMapper();
      var expected = mapper.readTree(node.getInputStream());
      assertEquals(0, node.waitFor());
      var registry = new BondRegistry();
      var logs = new ArrayList<List<Object>>();
      registry.bond("logger", (Logging.Logger) (level, args) -> logs.add(List.of(level, args[0])));
      var api = new Notifications(registry);
      var notification = new Notification("Résumé", "Text\n<&>", Map.of("hello", "world"));
      var out = new ArrayList<Object>();
      out.add(api.hasProvider());
      out.add(api.getProvider("missing").orElse(null));
      out.add(api.notifyAll(notification));
      var now = Clock.fixed(Instant.parse("2026-03-04T01:02:03.456Z"), ZoneOffset.UTC);
      for (var kind : NotificationChannel.Kind.values()) {
        var provider =
            new NotificationChannel(
                kind, base + "/" + kind, "fixture", Duration.ofSeconds(10), now);
        api.setProvider(provider.name(), provider);
        assertSame(provider, api.getProvider(provider.name()).orElseThrow());
      }
      api.setProvider(
          "broken",
          new Notifications.Provider() {
            public String name() {
              return "internal";
            }

            public Result send(Notification message) {
              throw new IllegalStateException("unavailable");
            }
          });
      out.add(api.hasProvider());
      out.add(api.getAllProviders().keySet());
      var sent = api.notifyAll(notification);
      assertEquals(1, sent.stream().map(Result::sentAt).distinct().count());
      assertTrue(
          Duration.between(Instant.parse(sent.getFirst().sentAt()), Instant.now()).abs().toSeconds()
              < 20);
      out.add(
          sent.stream()
              .map(r -> new Result(r.success(), r.error(), r.channel(), now.instant().toString()))
              .toList());
      out.add(logs);
      for (var kind : NotificationChannel.Kind.values())
        out.add(new NotificationChannel(kind, "", null).send(notification));
      out.add(
          new NotificationChannel(
                  NotificationChannel.Kind.webhook,
                  base + "/unsigned",
                  "",
                  Duration.ofSeconds(10),
                  now)
              .send(new Notification("test", "", null)));
      assertEquals(expected, mapper.valueToTree(out));
      assertEquals(Set.of("/slack", "/webhook", "/unsigned"), requests.keySet());
      requests.forEach(
          (path, pair) -> {
            assertEquals(2, pair.size());
            assertEquals(pair.getFirst(), pair.getLast(), path);
          });
      assertTrue(requests.get("/webhook").getFirst().get(2).matches("sha256=[a-f0-9]{64}"));
    } finally {
      server.stop(0);
    }
  }
}
