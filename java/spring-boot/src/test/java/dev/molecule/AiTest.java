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
          case Ai.Error error -> fail("Unexpected provider error: " + error.message());
          case Ai.Text text ->
              out.addObject().put("type", text.type()).put("content", text.content());
          case Ai.Done done ->
              out.addObject().put("type", done.type()).set("usage", JSON.valueToTree(done.usage()));
          default -> {}
        }
      assertEquals(c.required("events"), out);
    }
  }

  @Test
  void streamingToolsRetriesGoogleAndLocal() throws Exception {
    // 1. Compare Google & Local against published npm packages
    var proc =
        new ProcessBuilder("node", "../reference/ai-google-local.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var ref = JSON.readTree(proc.getInputStream());
    assertEquals(0, proc.waitFor());

    var gRef = ref.required("google");
    var gProvider =
        AiBonds.createProvider(
            "google",
            Map.of(
                "GEMINI_API_KEY",
                "contract-only",
                "GOOGLE_AI_BASE_URL",
                "https://generativelanguage.googleapis.com"),
            (req, body) -> {
              assertEquals(
                  "contract-only", req.headers().firstValue("x-goog-api-key").orElse(null));
              // No model is passed, so the request names the port's default: gemini-helium, the
              // @molecule/api-ai-google bond's default. gemini-2.5-pro is retired (404).
              assertTrue(req.uri().toString().contains("/models/gemini-helium:generateContent"));
              var json =
                  """
                  {
                    "responseId": "resp_g1",
                    "candidates": [{
                      "content": {
                        "role": "model",
                        "parts": [
                          {"text": "Thinking...", "thought": true},
                          {"text": "Hello from Gemini"},
                          {"functionCall": {"name": "lookup", "args": {"id": 7}}, "thoughtSignature": "c2lnMTIz"}
                        ]
                      },
                      "groundingMetadata": {"webSearchQueries": ["molecule java"]}
                    }],
                    "usageMetadata": {
                      "promptTokenCount": 100,
                      "cachedContentTokenCount": 30,
                      "candidatesTokenCount": 20,
                      "thoughtsTokenCount": 10
                    }
                  }
                  """;
              return new AiBonds.RawResponse(
                  200,
                  Map.of("content-type", "application/json"),
                  new java.io.ByteArrayInputStream(
                      json.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
            });
    assertEquals(gRef.required("name").asText(), gProvider.name());
    var gEvents =
        gProvider.chat(
            new Ai.Chat(
                List.of(new Ai.Message("user", "Hi")),
                "Be brief",
                null,
                null,
                null,
                List.of(
                    new Ai.Tool(
                        "lookup",
                        "Look up item",
                        Map.of(
                            "type",
                            "object",
                            "properties",
                            Map.of("id", Map.of("type", "number"))))),
                List.of(),
                false,
                null,
                null,
                null,
                null,
                List.of(),
                null,
                null,
                Map.of(),
                null,
                null));
    assertTrue(
        gEvents.stream()
            .anyMatch(e -> e instanceof Ai.ThinkingEvent t && "Thinking...".equals(t.content())));
    assertTrue(
        gEvents.stream()
            .anyMatch(e -> e instanceof Ai.Text t && "Hello from Gemini".equals(t.content())));
    var gTool =
        gEvents.stream()
            .filter(Ai.ToolUse.class::isInstance)
            .map(Ai.ToolUse.class::cast)
            .findFirst()
            .orElseThrow();
    assertEquals("lookup", gTool.name());
    assertEquals("c2lnMTIz", gTool.signature());
    var gDone =
        gEvents.stream()
            .filter(Ai.Done.class::isInstance)
            .map(Ai.Done.class::cast)
            .findFirst()
            .orElseThrow();
    assertEquals(70, gDone.usage().inputTokens());
    assertEquals(30, gDone.usage().outputTokens());
    assertEquals(30, gDone.usage().cacheReadInputTokens());
    assertEquals(10, gDone.usage().reasoningOutputTokens());
    assertEquals(1, gDone.usage().webSearchRequests());

    // Local keyless provider
    var lRef = ref.required("local");
    var lProvider =
        AiBonds.createProvider(
            "local",
            Map.of("LOCAL_AI_BASE_URL", "http://localhost:11434/v1"),
            (req, body) -> {
              assertTrue(req.headers().firstValue("authorization").isEmpty());
              assertEquals("http://localhost:11434/v1/chat/completions", req.uri().toString());
              var json =
                  """
                  {
                    "id": "chatcmpl-local-1",
                    "model": "llama3.1",
                    "choices": [{
                      "message": {
                        "role": "assistant",
                        "content": "Hello local",
                        "tool_calls": [{"id": "tc_1", "type": "function", "function": {"name": "ping", "arguments": "{\\"ok\\":true}"}}]
                      }
                    }],
                    "usage": {"prompt_tokens": 12, "completion_tokens": 6}
                  }
                  """;
              return new AiBonds.RawResponse(
                  200,
                  Map.of("content-type", "application/json"),
                  new java.io.ByteArrayInputStream(
                      json.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
            });
    assertEquals(lRef.required("name").asText(), lProvider.name());
    var lEvents =
        lProvider.chat(
            new Ai.Chat(List.of(new Ai.Message("user", "Ping")), "Local sys", null, null));
    assertTrue(
        lEvents.stream()
            .anyMatch(e -> e instanceof Ai.Text t && "Hello local".equals(t.content())));
    assertTrue(
        lEvents.stream().anyMatch(e -> e instanceof Ai.ToolUse u && "ping".equals(u.name())));

    // 2. Anthropic SSE streaming + retries + rateLimit callback
    var attempts = new java.util.concurrent.atomic.AtomicInteger();
    var rateLimits = new ArrayList<Ai.RateLimitEvent>();
    var anthropicSse =
        """
        data: {"type":"message_start","message":{"id":"msg_1","model":"claude-opus-5-5","usage":{"input_tokens":15,"output_tokens":0,"cache_read_input_tokens":5,"cache_creation_input_tokens":2}}}
        data: {"type":"ping"}
        data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}
        data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step1"}}
        data: {"type":"content_block_stop","index":0}
        data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}
        data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi!"}}
        data: {"type":"content_block_stop","index":1}
        data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_1","name":"calc"}}
        data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"x\\":1}"}}
        data: {"type":"content_block_stop","index":2}
        data: {"type":"message_delta","usage":{"output_tokens":9,"speed":"fast"}}
        """;
    var env = new StandardEnvironment();
    env.getPropertySources().addFirst(new MapPropertySource("t", Map.of("ANTHROPIC_API_KEY", "k")));
    var anth =
        new AiBonds(
            "anthropic",
            env,
            (req, body) -> {
              if (attempts.incrementAndGet() == 1)
                return new AiBonds.RawResponse(
                    529,
                    Map.of("retry-after", "1"),
                    new java.io.ByteArrayInputStream(
                        "{\"error\":{\"type\":\"overloaded_error\",\"message\":\"busy\"}}"
                            .getBytes(java.nio.charset.StandardCharsets.UTF_8)));
              return new AiBonds.RawResponse(
                  200,
                  Map.of("content-type", "text/event-stream"),
                  new java.io.ByteArrayInputStream(
                      anthropicSse.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
            },
            rateLimits::add,
            2);
    var streamed = new ArrayList<Ai.Event>();
    anth.chatStream(
        new Ai.Chat(
            List.of(new Ai.Message("user", "Run")),
            "sys",
            null,
            null,
            null,
            List.of(new Ai.Tool("calc", "Calculate", Map.of("type", "object"))),
            List.of(),
            true,
            Ai.Thinking.withEffort("high"),
            "fast",
            Ai.CacheControl.ephemeral(),
            Ai.ToolChoice.required(),
            List.of(),
            "user_hash",
            "req_1",
            Map.of(),
            null,
            null),
        streamed::add);
    assertEquals(2, attempts.get());
    assertEquals(1, rateLimits.size());
    assertEquals(529, rateLimits.getFirst().status());
    assertTrue(streamed.stream().anyMatch(Ai.KeepAlive.class::isInstance));
    assertTrue(streamed.stream().anyMatch(Ai.UsageEvent.class::isInstance));
    assertTrue(
        streamed.stream()
            .anyMatch(e -> e instanceof Ai.ThinkingEvent t && "step1".equals(t.content())));
    assertTrue(
        streamed.stream().anyMatch(e -> e instanceof Ai.Text t && "Hi!".equals(t.content())));
    assertTrue(
        streamed.stream().anyMatch(e -> e instanceof Ai.ToolUseStart s && "calc".equals(s.name())));
    assertTrue(streamed.stream().anyMatch(e -> e instanceof Ai.ToolInputDelta d && d.chars() == 7));
    assertTrue(
        streamed.stream().anyMatch(e -> e instanceof Ai.ToolUse u && "calc".equals(u.name())));
    var aDone =
        streamed.stream()
            .filter(Ai.Done.class::isInstance)
            .map(Ai.Done.class::cast)
            .findFirst()
            .orElseThrow();
    assertEquals("fast", aDone.usage().speed());
    assertEquals(2, aDone.usage().cacheCreationInputTokens());

    // 3. OpenAI Responses SSE + DeepSeek image estimate
    var ds = AiBonds.createProvider("deepseek", Map.of("DEEPSEEK_API_KEY", "k"), null);
    assertTrue(
        ds.estimateImageInputTokens(new Ai.ImageInputSize("deepseek-flash", "image/png", 560, 560))
            .known());
    assertEquals("toolu_a_b", AiBonds.toAnthropicToolId("toolu:a/b"));
  }
}
