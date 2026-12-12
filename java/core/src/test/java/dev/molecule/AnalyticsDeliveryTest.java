package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.sun.net.httpserver.HttpServer;
import java.net.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import org.junit.jupiter.api.Test;

class AnalyticsDeliveryTest {
  private static final ObjectMapper JSON = new ObjectMapper();

  @Test
  void publishedAnalytics() throws Exception {
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    String base = "http://127.0.0.1:" + server.getAddress().getPort();
    var http = new ConcurrentLinkedQueue<JsonNode>();
    var axiom = new ConcurrentLinkedQueue<JsonNode>();
    var attempts = new ConcurrentHashMap<String, Integer>();
    server.createContext(
        "/",
        exchange -> {
          try (exchange) {
            var uri = exchange.getRequestURI();
            var path = uri.getPath();
            var h = exchange.getRequestHeaders();
            String body =
                new String(
                    exchange.getRequestBody().readAllBytes(),
                    java.nio.charset.StandardCharsets.UTF_8);
            int status;
            byte[] response;
            if (path.startsWith("/http/")) {
              http.add(
                  JSON.valueToTree(
                      List.of(
                          path,
                          exchange.getRequestMethod(),
                          h.getFirst("content-type"),
                          JSON.readTree(body))));
              status = Integer.parseInt(path.substring(6)) % 3 == 0 ? 418 : 200;
              response = new byte[0];
            } else {
              var headers = new TreeMap<String, String>();
              for (var key : List.of("authorization", "content-type", "x-axiom-org-id"))
                if (h.containsKey(key)) headers.put(key, h.getFirst(key));
              var lines = JSON.createArrayNode();
              for (var line : body.split("\n")) lines.add(JSON.readTree(line));
              axiom.add(
                  JSON.valueToTree(
                      Map.of(
                          "url",
                          base + uri.toASCIIString(),
                          "method",
                          exchange.getRequestMethod(),
                          "headers",
                          headers,
                          "body",
                          lines)));
              int i = Integer.parseInt(path.substring(path.lastIndexOf("数据") + 2));
              int call = attempts.merge(path, 1, Integer::sum);
              status =
                  switch (i % 7) {
                    case 0 -> 429;
                    case 1 -> 403;
                    case 2 -> call == 1 ? 503 : 200;
                    case 3 -> 500;
                    default -> 200;
                  };
              exchange.getResponseHeaders().add("Retry-After", "0");
              response = JSON.writeValueAsBytes(Map.of("failed", i % 5 == 1 ? 1 : 0));
            }
            exchange.sendResponseHeaders(status, response.length);
            exchange.getResponseBody().write(response);
          }
        });
    server.start();
    try {
      var p =
          new ProcessBuilder("node", "../reference/analytics-delivery.mjs", base)
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var data = JSON.readTree(p.getInputStream());
      assertEquals(0, p.waitFor());
      var clock = Clock.fixed(Instant.ofEpochMilli(data.get("now").asLong()), ZoneOffset.UTC);
      assertEquals(36, data.get("rows").size());
      var expected = new ArrayList<>(http);
      http.clear();
      attempts.clear();
      var posted = new ArrayList<>(axiom);
      axiom.clear();
      assertEquals(140, expected.size());
      for (var row : data.get("rows")) {
        var cfg = row.get("config");
        var errors = new ArrayList<String>();
        var sink =
            new HttpAnalytics(
                cfg.get("url").textValue(),
                cfg.path("source").textValue(),
                null,
                e -> errors.add(e.getMessage()),
                clock);
        var setup = (com.fasterxml.jackson.databind.node.ObjectNode) row.get("setup").deepCopy();
        var stamp = setup.withObject("/stamp");
        stamp.set("service", setup.remove("service"));
        stamp.set("env", setup.remove("env"));
        var config = JSON.treeToValue(setup, AxiomIngester.Config.class);
        var dest = new AxiomIngester(config, clock, null, null);
        var provider = new AxiomAnalytics(dest, clock);
        var event = row.get("event");
        var type = new com.fasterxml.jackson.core.type.TypeReference<Map<String, Object>>() {};
        var tracked =
            new Analytics.Event(
                event.get("name").asText(),
                JSON.convertValue(event.get("properties"), type),
                event.has("timestamp") ? Instant.parse(event.get("timestamp").asText()) : null,
                event.path("userId").textValue(),
                event.path("anonymousId").textValue());
        try (provider) {
          for (Analytics.Sink service : List.<Analytics.Sink>of(sink, provider)) {
            service.identify(JSON.treeToValue(row.get("user"), Analytics.User.class));
            service.track(tracked);
            service.page(JSON.treeToValue(row.get("page"), Analytics.Page.class));
            service.group("team", JSON.convertValue(row.get("traits"), type));
          }
          assertEquals(row.get("errors"), JSON.valueToTree(errors));
          assertEquals(row.get("before"), JSON.readTree(JSON.writeValueAsBytes(provider.stats())));
          provider.flush();
          assertEquals(row.get("after"), JSON.readTree(JSON.writeValueAsBytes(provider.stats())));
        }
        provider.track(tracked);
        assertEquals(row.get("end"), JSON.readTree(JSON.writeValueAsBytes(provider.stats())));
      }
      assertEquals(expected.size(), http.size());
      for (var value : expected) assertEquals(value, http.remove());
      assertFalse(posted.isEmpty());
      assertEquals(posted.size(), axiom.size());
      for (var value : posted) assertEquals(value, axiom.remove());
    } finally {
      server.stop(0);
    }
  }
}
