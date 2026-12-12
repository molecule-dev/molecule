package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.sun.net.httpserver.HttpServer;
import dev.molecule.Monitoring.*;
import java.net.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class MonitoringTest {
  @Test
  void publishedTransitions() throws Exception {
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/",
        x -> {
          try (x) {
            x.sendResponseHeaders(204, -1);
          }
        });
    server.start();
    try (var cache = new MemoryCache()) {
      String url = "http://127.0.0.1:" + server.getAddress().getPort();
      var node =
          new ProcessBuilder("node", "../reference/monitoring.mjs", url)
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var mapper = new ObjectMapper();
      var ref = mapper.readTree(node.getInputStream());
      assertEquals(0, node.waitFor());
      var clock = Clock.fixed(Instant.parse("2025-01-02T03:04:05Z"), ZoneOffset.UTC);
      var registry = new BondRegistry();
      var api = new Monitoring(registry, clock);
      var out = new ArrayList<Object>();
      var logs = new ArrayList<Object>();
      out.add(api.hasProvider());
      out.add(api.getOptionalProvider().orElse(null));
      out.add(assertThrows(IllegalStateException.class, api::getProvider).getMessage());
      registry.bond("logger", (Logging.Logger) (level, args) -> logs.add(List.of(level, args[0])));
      var provider = new DefaultMonitoring(registry, 100, clock);
      api.setProvider(provider);
      registry.validateBonds();
      out.add(api.hasProvider());
      out.add(api.getProvider() == provider);
      out.add(api.getOptionalProvider().orElseThrow() == provider);
      out.add(api.getLatest());
      out.add(api.runAll());
      provider.register(api.createDatabaseCheck(null, null));
      provider.register(api.createCacheCheck(null, null));
      provider.register(api.createBondCheck("demo", null, null));
      provider.register(
          api.createCustomCheck("app", () -> new Result(Status.degraded, 78L, null), null));
      out.add(provider.getRegisteredChecks());
      out.add(api.runAll());
      out.add(api.runAll());
      registry.bond("database", (Monitoring.Database) () -> {});
      registry.bond("cache", cache);
      registry.bond("demo", new Object());
      out.add(api.runAll());
      assertTrue(cache.get("__molecule_health_check__").isEmpty());
      provider.register(
          api.createCustomCheck("app", () -> new Result(Status.operational, null, null), null));
      out.add(api.runAll());
      provider.register(
          api.createCustomCheck(
              "app",
              () -> {
                throw new IllegalStateException("offline");
              },
              null));
      provider.register(
          api.createCustomCheck(
              "slow",
              () -> {
                Thread.sleep(1000);
                return new Result(Status.operational, null, null);
              },
              null));
      out.add(api.runAll());
      out.add(api.getLatest());
      out.add(provider.deregister("app"));
      out.add(provider.deregister("app"));
      out.add(provider.getRegisteredChecks());
      for (var options :
          Arrays.asList(
              null,
              new HttpOptions(null, null, null, 401, null),
              new HttpOptions(null, null, null, null, -1L))) {
        var check = api.createHttpCheck(url, options);
        out.add(List.of(check.name(), check.category(), check.check()));
      }
      assertEquals(ref.required("logs"), mapper.valueToTree(logs));
      var actual = mapper.readTree(mapper.writeValueAsBytes(out));
      var expected = ref.required("out");
      assertEquals(expected.size(), actual.size());
      for (int i = 0; i < actual.size(); i++)
        assertEquals(expected.get(i), actual.get(i), "row " + i);
    } finally {
      server.stop(0);
    }
  }
}
