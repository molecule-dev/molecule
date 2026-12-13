package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class ResourceRateLimitTest {
  private final ObjectMapper json = new ObjectMapper();

  @Test
  void publishedAndWorkspaceRoutes() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/resource-limit.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var suite = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(128, suite.size());
    for (var item : suite) {
      var registry = new BondRegistry();
      var logs = new ArrayList<Map<String, Object>>();
      String scope = item.required("scope").textValue();
      var options =
          item.has("options")
              ? json.treeToValue(item.get("options"), ResourceRateLimit.Options.class)
              : null;
      var route =
          new ResourceRateLimit(
              registry,
              scope,
              options,
              (key, message) -> message,
              (message, ex) ->
                  logs.add(Map.of("message", message, "failure", ex != null, "scope", scope)));
      var i = item.required("i").intValue();
      assertEquals(6, item.required("results").size());
      for (var ref : item.get("results")) {
        String mode = ref.required("mode").textValue();
        logs.clear();
        var calls = json.createArrayNode();
        if (mode.equals("missing")) registry.unbond("rate-limit");
        else
          registry.bond(
              "rate-limit",
              java.lang.reflect.Proxy.newProxyInstance(
                  getClass().getClassLoader(),
                  new Class<?>[] {RateLimit.Limiter.class},
                  (proxy, method, args) -> {
                    assertEquals("consume", method.getName());
                    var call =
                        calls
                            .addObject()
                            .put("key", (String) args[0])
                            .put("cost", Math.toIntExact((long) args[1]));
                    if (args[2] instanceof RateLimit.Limits limits) {
                      var opts = call.putObject("limits");
                      if (limits.max() != null) opts.put("max", limits.max().intValue());
                      if (limits.windowMs() != null)
                        opts.put("windowMs", limits.windowMs().intValue());
                    } else call.putNull("limits");
                    if (mode.equals("error")) throw new IllegalStateException("test");
                    return new RateLimit.Result(
                        mode.equals("ok"), i, 100, 1800000000000L + i, i % 2 == 1 ? 7L : null);
                  }));
        var result = route.check(item.path("ip").textValue(), item.path("actor").textValue());
        assertEquals(ref.get("call").isNull() ? 0 : 1, calls.size());
        if (!calls.isEmpty()) assertEquals(ref.get("call"), calls.get(0));
        assertEquals(ref.required("logs"), json.valueToTree(logs));
        assertEquals(ref.required("next").intValue(), result.proceed() ? 1 : 0);
        assertEquals(ref.required("decision"), json.valueToTree(result));
      }
    }
  }
}
