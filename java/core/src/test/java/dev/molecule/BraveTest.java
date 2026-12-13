package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import com.sun.net.httpserver.HttpServer;
import dev.molecule.WebSearch.*;
import java.net.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class BraveTest {
  @Test
  void publishedSearch() throws Exception {
    var json = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    var p =
        new ProcessBuilder("node", "../reference/brave.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var rows = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(128, rows.size());
    var current = new java.util.concurrent.atomic.AtomicReference<JsonNode>();
    var requests = new java.util.concurrent.ConcurrentLinkedQueue<JsonNode>();
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/",
        exchange -> {
          try (exchange) {
            var h = exchange.getRequestHeaders();
            requests.add(
                json.createObjectNode()
                    .put("method", exchange.getRequestMethod())
                    .put("url", exchange.getRequestURI().toASCIIString())
                    .put("token", h.getFirst("X-Subscription-Token"))
                    .put("accept", h.getFirst("Accept")));
            var row = current.get();
            var bytes = row.get("body").asText().getBytes(UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(row.get("status").asInt(), bytes.length);
            exchange.getResponseBody().write(bytes);
          }
        });
    server.start();
    try {
      var base = "http://127.0.0.1:" + server.getAddress().getPort() + "///";
      for (var row : rows) {
        current.set(row);
        var registry = new BondRegistry();
        var service = new WebSearch(registry);
        service.setProvider(
            new BraveSearch(
                registry,
                row.get("key").asText(),
                base,
                15000,
                json.treeToValue(row.get("defaults"), Options.class)));
        assertEquals(row.get("name").asText(), service.requireProvider().name());
        var options = json.treeToValue(row.get("options"), Options.class);
        String query = row.get("query").asText();
        if (row.has("error")) {
          var error = assertThrows(BraveSearch.Failure.class, () -> service.search(query, options));
          assertEquals(row.get("error").get("message").asText(), error.getMessage());
          assertEquals(row.get("error").get("status").asInt(), error.status);
        } else assertEquals(row.get("result"), json.valueToTree(service.search(query, options)));
        assertEquals(row.get("request"), requests.poll());
        assertTrue(requests.isEmpty());
      }
    } finally {
      server.stop(0);
    }
  }
}
