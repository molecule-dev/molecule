package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.*;
import dev.molecule.Uptime.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.*;

class UptimeTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static JsonNode data;
  private static HttpServer server;
  private static final java.util.concurrent.ExecutorService workers =
      java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor();

  @BeforeAll
  static void start() throws Exception {
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.setExecutor(workers);
    server.createContext(
        "/",
        exchange -> {
          try (exchange) {
            String path = exchange.getRequestURI().getPath();
            String redirect =
                switch (path) {
                  case "/redirect" -> "/ok";
                  case "/loop" -> "/loop";
                  case "/scheme" -> "ftp://example.invalid";
                  default -> null;
                };
            var headers = exchange.getResponseHeaders();
            headers.set("Content-Type", "text/plain");
            headers.set("X-Private", "discard");
            headers.set("Connection", "close");
            if (redirect != null) headers.set("Location", redirect);
            int code = redirect != null ? 302 : path.equals("/missing") ? 404 : 200;
            byte[] bytes =
                (path.equals("/large")
                        ? "a".repeat(1000000) + "ok"
                        : path.equals("/missing") ? "missing" : "ok")
                    .getBytes(StandardCharsets.UTF_8);
            boolean head = "HEAD".equals(exchange.getRequestMethod());
            exchange.sendResponseHeaders(code, head ? -1 : bytes.length);
            if (!head) exchange.getResponseBody().write(bytes);
          }
        });
    server.start();
    var process =
        new ProcessBuilder(
                "node",
                "../reference/uptime.mjs",
                "http://127.0.0.1:" + server.getAddress().getPort())
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    data = JSON.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
  }

  @AfterAll
  static void end() {
    if (server != null) server.stop(0);
    workers.close();
  }

  @Test
  void contract() throws Exception {
    assertEquals(data.get("limits"), JSON.valueToTree(Uptime.LIMITS));
    assertTrue(data.get("ips").size() > 1800);
    for (var row : data.get("ips")) {
      var ip = row.get(0).asText();
      assertEquals(row.get(1).asBoolean(), Uptime.isPublicIpv4(ip), ip);
      assertEquals(row.get(2).asBoolean(), Uptime.isPublicIpv6(ip), ip);
      assertEquals(row.get(3), JSON.valueToTree(Uptime.ipv6ToBytes(ip)), ip);
    }
    assertFalse(Uptime.isDialable(List.of(new Address("8.8.8.8", 4), new Address("::1", 6))));
    assertTrue(Uptime.resolvePublicAddress("localhost").isEmpty());
    assertTrue(Uptime.resolvePublicAddress("::ffff:127.0.0.1").isEmpty());
    assertEquals(new Address("8.8.8.8", 4), Uptime.resolvePublicAddress("8.8.8.8").orElseThrow());
    for (var row : data.get("specs"))
      assertEquals(
          row.get(1),
          JSON.valueToTree(Uptime.validateProbeSpec(JSON.convertValue(row.get(0), Object.class))),
          row.toString());
    assertEquals(960, data.get("verdicts").size());
    for (var row : data.get("verdicts"))
      assertEquals(
          row.get(2),
          JSON.valueToTree(
              Uptime.deriveProbeStatus(
                  JSON.treeToValue(row.get(0), Observation.class),
                  JSON.treeToValue(row.get(1), Spec.class))));
    var core = new Uptime(new BondRegistry());
    assertEquals(data.get("before").asBoolean(), core.hasProvider());
    assertEquals(
        data.get("error").asText(),
        assertThrows(IllegalStateException.class, core::getProvider).getMessage());
    var spec = Uptime.validateProbeSpec(Map.of("url", "https://example.invalid")).require();
    var received = new java.util.concurrent.atomic.AtomicReference<Spec>();
    core.setProvider(
        value -> {
          received.set(value);
          return null;
        });
    assertTrue(core.hasProvider());
    core.probe(spec);
    assertSame(spec, received.get());
  }

  @Test
  void loopback() throws Exception {
    var core = new Uptime(new BondRegistry());
    assertEquals(14, data.get("live").size());
    for (var row : data.get("live")) {
      core.setProvider(new UptimeFetch(row.get("local").asBoolean(), null));
      var result =
          core.probe(
              Uptime.validateProbeSpec(JSON.convertValue(row.get("spec"), Object.class)).require());
      ObjectNode expected = (ObjectNode) row.get("result"), actual = JSON.valueToTree(result);
      for (var obj : List.of(expected, actual)) {
        assertNotNull(Instant.parse(obj.remove("checkedAt").asText()));
        if (row.get("local").asBoolean() && obj.has("httpStatus")) {
          assertTrue(obj.has("latencyMs"));
          assertTrue(obj.remove("latencyMs").asLong() >= 0);
        }
      }
      assertEquals(expected, actual);
    }
  }
}
