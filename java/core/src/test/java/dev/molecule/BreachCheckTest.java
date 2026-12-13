package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class BreachCheckTest {
  @Test
  void publishedRangeRequests() throws Exception {
    var process =
        new ProcessBuilder("node", "../reference/breach.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var cases = json.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
    assertEquals(4, cases.size());
    for (var test : cases) {
      var input = test.get("text").textValue();
      var split = BreachCheck.sha1Split(input);
      assertEquals(test.get("prefix").textValue(), split.prefix());
      assertEquals(test.get("suffix").textValue(), split.suffix());
      for (var pair : test.get("counts"))
        assertEquals(
            pair.get(1).longValue(),
            BreachCheck.findCountForSuffix(pair.get(0).textValue(), split.suffix()));
      var events = new ArrayList<List<?>>();
      var cache =
          new BreachCheck.Cache() {
            private final Map<String, String> values = new HashMap<>();

            public Optional<String> get(String key) {
              events.add(List.of("get", key));
              return Optional.ofNullable(values.get(key));
            }

            public void set(String key, String body, long ttl) {
              events.add(List.of("set", key, ttl));
              values.put(key, body);
            }
          };
      var results = new ArrayList<BreachCheck.Result>();
      for (boolean padding : new boolean[] {true, true, false}) {
        var defaults = new BreachCheck.Options();
        var options =
            new BreachCheck.Options(
                defaults.apiUrl(),
                defaults.userAgent(),
                padding,
                defaults.cacheTtlMs(),
                defaults.timeoutMs());
        results.add(
            BreachCheck.checkPassword(
                input,
                options,
                cache,
                request -> {
                  events.add(
                      List.of(
                          "request",
                          request.uri().toString(),
                          request.headers().firstValue("User-Agent").orElseThrow(),
                          request.headers().firstValue("Add-Padding").orElse("")));
                  assertEquals(5000, request.timeout().orElseThrow().toMillis());
                  return new BreachCheck.Response(200, "OK", split.suffix() + ":42");
                }));
      }
      assertEquals(test.get("results"), json.readTree(json.writeValueAsBytes(results)));
      assertEquals(test.get("events"), json.readTree(json.writeValueAsBytes(events)));
    }
    var failure =
        assertThrows(
            java.io.IOException.class,
            () ->
                BreachCheck.checkPassword(
                    "test",
                    new BreachCheck.Options(),
                    null,
                    request -> new BreachCheck.Response(503, "Unavailable", "")));
    assertEquals("breach-check: HIBP API returned 503 Unavailable", failure.getMessage());
  }
}
