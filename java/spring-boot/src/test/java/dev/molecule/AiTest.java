package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.nio.file.Path;
import java.util.*;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.env.*;

class AiTest {
  private static final ObjectMapper JSON =
      new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
  private static JsonNode reference;

  @BeforeAll
  static void publishedPackages(@TempDir Path temp) throws Exception {
    var output = temp.resolve("ai.json").toFile();
    var process =
        new ProcessBuilder("node", "../reference/ai.mjs")
            .redirectOutput(output)
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    assertTrue(process.waitFor(30, TimeUnit.SECONDS));
    assertEquals(0, process.exitValue());
    reference = JSON.readTree(output);
  }

  record Named(String name) implements Ai.Provider {
    public List<Ai.Event> chat(Ai.Chat params) {
      throw new AssertionError("Unexpected chat");
    }
  }

  @Test
  void publishedSelection() {
    var registry = new BondRegistry();
    var ai = new Ai(registry);
    var access = reference.required("access");
    assertEquals(4, access.size());
    for (int i = 0; i < 4; i++) {
      if (i == 1) ai.setProvider("primary", new Named("one"));
      if (i == 2) ai.setProvider("secondary", new Named("two"));
      if (i == 3) ai.setProvider(new Named("explicit"));
      var row = access.get(i);
      assertEquals(ai.getProvider(), new Ai(registry).getProvider());
      assertEquals(
          row.required("name").textValue(), ai.getProvider().map(Ai.Provider::name).orElse(null));
      assertEquals(
          row.required("named").textValue(),
          ai.getProviderByName("primary").map(Ai.Provider::name).orElse(null));
      assertEquals(row.required("has").booleanValue(), ai.hasProvider());
      assertEquals(row.required("names"), JSON.valueToTree(ai.getAllProviders().keySet()));
      if (row.required("error").isNull())
        assertSame(ai.requireProvider(), ai.getProvider().orElseThrow());
      else
        assertEquals(
            row.get("error").asText(),
            assertThrows(IllegalStateException.class, ai::requireProvider).getMessage());
    }
  }

  @Test
  void publishedImageEstimates() {
    var image = new Ai.ImageInputSize("example", "image/png");
    var actual = JSON.createArrayNode();
    actual.add(JSON.<JsonNode>valueToTree(Ai.estimateImageInputTokens(null, image)));
    actual.add(
        JSON.<JsonNode>valueToTree(Ai.estimateImageInputTokens(new Named("default"), image)));
    for (double upper : List.of(0d, 43.5d, -1d, Double.POSITIVE_INFINITY, Double.NaN)) {
      var provider =
          new Ai.Provider() {
            public String name() {
              return "test";
            }

            public List<Ai.Event> chat(Ai.Chat params) {
              throw new AssertionError();
            }

            public Ai.ImageInputTokenEstimate estimateImageInputTokens(Ai.ImageInputSize value) {
              assertSame(image, value);
              return new Ai.ImageInputTokenEstimate(true, upper);
            }
          };
      actual.add(JSON.<JsonNode>valueToTree(Ai.estimateImageInputTokens(provider, image)));
    }
    var expected = reference.required("estimates");
    assertEquals(7, expected.size());
    for (int i = 0; i < actual.size(); i++) {
      assertEquals(expected.get(i).required("known"), actual.get(i).required("known"));
      assertEquals(expected.get(i).size(), actual.get(i).size());
      if (expected.get(i).has("upperBoundTokens"))
        assertEquals(
            expected.get(i).required("upperBoundTokens").asDouble(),
            actual.get(i).required("upperBoundTokens").asDouble());
    }
  }

  @Test
  void publishedChat() throws Exception {
    compare("cases", List.of());
  }

  @Test
  void publishedImageRequests() throws Exception {
    compare("images", List.of(new Ai.Image("image/png", "aGVsbG8=")));
  }

  private void compare(String field, List<Ai.Image> images) throws Exception {
    var cases = reference.required(field);
    assertEquals(9, cases.size());
    for (var c : cases) {
      var name = c.required("name").asText();
      var prefix = name.equals("alibaba") ? "DASHSCOPE" : name.toUpperCase(Locale.ROOT);
      var env = new StandardEnvironment();
      env.getPropertySources()
          .addFirst(
              new MapPropertySource(
                  "test",
                  Map.of(
                      prefix + "_BASE_URL",
                      c.required("baseUrl").asText(),
                      prefix + "_API_KEY",
                      "contract-only")));
      var provider =
          new AiBonds(
              name,
              env,
              (request, body) -> {
                var r = c.required("request");
                assertEquals(r.required("url").asText(), request.uri().toString());
                assertEquals(r.required("method").asText(), request.method());
                for (var pair :
                    Map.of(
                            "authorization",
                            "authorization",
                            "key",
                            "x-api-key",
                            "version",
                            "anthropic-version")
                        .entrySet())
                  assertEquals(
                      r.required(pair.getKey()).textValue(),
                      request.headers().firstValue(pair.getValue()).orElse(null));
                assertEquals(r.required("body"), JSON.readTree(body));
                return c.required("response");
              });
      var events =
          provider.chat(
              new Ai.Chat(
                  List.of(new Ai.Message("user", "Hello", images)), "Be concise", null, null));
      var out = JSON.createArrayNode();
      for (var event : events)
        switch (event) {
          case Ai.Error error -> fail("Unexpected provider error");
          case Ai.Text text ->
              out.addObject().put("type", text.type()).put("content", text.content());
          case Ai.Done done ->
              out.addObject().put("type", done.type()).set("usage", JSON.valueToTree(done.usage()));
        }
      assertEquals(c.required("events"), out);
    }
  }
}
