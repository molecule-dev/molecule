package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.ContentClassifier.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class ClassifierTest {
  @Test
  void publishedClassifiers() throws Exception {
    var json = new ObjectMapper();
    var p =
        new ProcessBuilder("node", "../reference/classifier.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(352, data.size());
    for (var test : data) {
      var registry = new BondRegistry();
      var http = new Http(registry);
      var calls = json.createArrayNode();
      boolean broker = test.get("broker").asBoolean();
      http.setClient(
          (url, args) -> {
            var request = calls.addObject().put("url", url);
            for (var prop : List.of("method", "headers", "body", "redirect"))
              request.set(prop, json.valueToTree(args.get(prop)));
            assertEquals(30000, args.get("timeout"));
            String body = test.get("body").asText();
            Object parsed = broker ? body : body.equals("bad") ? null : json.readTree(body);
            return new Http.Response(
                test.get("status").asInt(),
                "",
                Map.of("retry-after", "3.2"),
                parsed,
                new Http.Request(url));
          });
      var cfg = test.get("config");
      String key = cfg.get("apiKey").asText(), base = cfg.get("baseUrl").asText();
      var selected =
          broker
              ? ContentClassifier.hosted(new Broker(http, key, base, null))
              : ContentClassifier.openAi(http, key, base, cfg.path("model").textValue(), 30000);
      new ContentModeration<>(registry, Object.class, ContentClassifier.class)
          .setClassifier(selected);
      var service = ContentClassifier.require(registry);
      assertEquals(test.get("name").asText(), service.name());
      var opts = json.treeToValue(test.get("options"), Options.class);
      java.util.function.Supplier<Result> run =
          () ->
              test.get("image").asBoolean()
                  ? service.checkImage(
                      test.get("large").asBoolean()
                          ? new byte[4194305]
                          : new byte[] {0, 5, (byte) 199, (byte) 255},
                      opts)
                  : service.check("example π", opts);
      if (test.has("error")) {
        var expected = test.get("error");
        var e = assertThrows(RuntimeException.class, run::get);
        assertEquals(expected.get("message").asText(), e.getMessage());
        if (broker) {
          var f = assertInstanceOf(Broker.Failure.class, e);
          assertEquals(expected.get("status").asInt(), f.status);
          assertEquals(expected.path("errorKey").textValue(), f.errorKey);
          assertEquals(
              expected.has("retryAfterSeconds") ? expected.get("retryAfterSeconds").asLong() : null,
              f.retryAfterSeconds);
        } else
          assertEquals(expected.get("status").asInt(), assertInstanceOf(Failure.class, e).status);
      } else assertEquals(test.get("result"), json.valueToTree(run.get()));
      assertEquals(test.has("request") ? 1 : 0, calls.size());
      if (!calls.isEmpty()) assertEquals(test.get("request"), calls.get(0));
    }
  }
}
