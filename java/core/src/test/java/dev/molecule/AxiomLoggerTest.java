package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class AxiomLoggerTest {
  @Test
  void publishedLogger() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/axiom-log.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock = Clock.systemUTC();
    var cycle = new LinkedHashMap<String, Object>();
    cycle.put("n", new java.math.BigInteger("123456789012345678901"));
    cycle.put("self", cycle);
    assertEquals(
        data.get("cycle").textValue(), json.writeValueAsString(AxiomIngester.safeValue(cycle)));
    for (var pair : data.get("urls"))
      assertEquals(pair.get(1).textValue(), AxiomIngester.ingestUrl(pair.get(0).textValue(), null));
    for (var pair : data.get("retry"))
      assertEquals(
          pair.get(1).isNull() ? null : Long.valueOf(pair.get(1).longValue()),
          AxiomIngester.retryAfterMs(pair.get(0).textValue(), clock));
    assertEquals(10, data.get("rows").size());
    for (var row : data.get("rows")) {
      var cfg =
          new AxiomIngester.Config(
              "fixture", "logs", null, null, null, null, null, null, null, null, null, null, null);
      var calls = json.createArrayNode();
      var mirror = json.createArrayNode();
      var destination =
          new AxiomIngester(
              cfg,
              clock,
              fields -> {
                assertTrue(fields.containsKey("_time"));
                fields.remove("_time");
                calls.add(json.valueToTree(fields));
                return null;
              },
              null);
      try (var logger =
          new AxiomLogger(
              destination,
              (level, args) -> {
                var log = mirror.addArray().add(level.name());
                for (Object arg : args) log.add(json.valueToTree(arg));
              },
              Logging.Level.valueOf(row.get("level").textValue()),
              row.get("mode").asText().equals("json"))) {
        assertEquals(60, row.get("mirror").size());
        for (var invocation : row.get("mirror")) {
          var args = json.convertValue(invocation, Object[].class);
          logger.log(
              Logging.Level.valueOf(args[0].toString()), Arrays.copyOfRange(args, 1, args.length));
        }
        assertEquals(row.get("calls"), calls);
        assertEquals(row.get("mirror"), mirror);
      }
    }
  }
}
