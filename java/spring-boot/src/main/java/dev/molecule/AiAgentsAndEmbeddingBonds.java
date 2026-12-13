package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.*;

/**
 * AI agent loop, agent runtimes (Claude Code, Pi), embeddings (Gemini, EmbeddingGemma, Local), and
 * Pinecone vector store bonds.
 */
public final class AiAgentsAndEmbeddingBonds {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final HttpClient HTTP =
      HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();

  private AiAgentsAndEmbeddingBonds() {}

  // ---- @molecule/api-ai-agents-llm ----
  public static final class LlmAgent {
    public static final class AgentRunError extends RuntimeException {
      private static final long serialVersionUID = 1L;

      public AgentRunError(String message) {
        super(message);
      }
    }

    public record RunResult(String text, int turns, List<String> toolCalls) {}

    public static RunResult run(
        Ai.Provider provider, String prompt, List<Ai.Tool> tools, int maxTurns) throws IOException {
      var messages = new ArrayList<Ai.Message>();
      messages.add(new Ai.Message("user", prompt));
      var byName = new LinkedHashMap<String, Ai.Tool>();
      if (tools != null) for (var t : tools) byName.put(t.name(), t);
      var called = new ArrayList<String>();
      StringBuilder lastText = new StringBuilder();
      for (int turn = 1; turn <= Math.max(1, maxTurns); turn++) {
        lastText.setLength(0);
        var pendingTools = new ArrayList<Ai.ToolUse>();
        var events =
            provider.chat(
                new Ai.Chat(
                    messages, null, null, null, null, tools, null, false, null, null, null, null,
                    null, null, null, null, null, null));
        for (var ev : events) {
          switch (ev) {
            case Ai.Text t -> lastText.append(t.content());
            case Ai.ToolUse u -> pendingTools.add(u);
            case Ai.Error err -> throw new AgentRunError(err.message());
            default -> {}
          }
        }
        if (pendingTools.isEmpty()) {
          return new RunResult(lastText.toString(), turn, List.copyOf(called));
        }
        var assistantBlocks = new ArrayList<Ai.ContentBlock>();
        if (!lastText.isEmpty()) assistantBlocks.add(new Ai.TextBlock(lastText.toString()));
        var resultBlocks = new ArrayList<Ai.ContentBlock>();
        for (var u : pendingTools) {
          called.add(u.name());
          assistantBlocks.add(new Ai.ToolUseBlock(u.id(), u.name(), u.input(), u.signature()));
          var tool = byName.get(u.name());
          Object out;
          try {
            out =
                tool == null
                    ? Map.of("error", "Unknown tool: " + u.name())
                    : tool.execute().execute(u.input());
          } catch (Exception ex) {
            out = Map.of("error", Objects.requireNonNullElse(ex.getMessage(), ex.toString()));
          }
          resultBlocks.add(new Ai.ToolResultBlock(u.id(), JSON.writeValueAsString(out)));
        }
        messages.add(new Ai.Message("assistant", "", List.of(), assistantBlocks, null));
        messages.add(new Ai.Message("user", "", List.of(), resultBlocks, null));
      }
      throw new AgentRunError("Agent exceeded max turns: " + maxTurns);
    }
  }

  // ---- @molecule/api-agent-runtime-claude-code & @molecule/api-agent-runtime-pi ----
  public static final class AgentRuntimes {
    public static final List<String> CLAUDE_CODE_ALLOWED_HOSTS =
        List.of(
            "api.anthropic.com",
            "github.com",
            "api.github.com",
            "codeload.github.com",
            "objects.githubusercontent.com",
            "registry.npmjs.org");
    public static final List<String> PI_ALLOWED_HOSTS =
        List.of(
            "github.com",
            "api.github.com",
            "codeload.github.com",
            "objects.githubusercontent.com",
            "registry.npmjs.org");

    public static String resolvePiModel(String id, Map<String, String> modelMap) {
      if (id == null || id.isBlank()) throw new IllegalArgumentException("Model id is required");
      if (id.contains("/")) return id;
      if (modelMap != null && modelMap.containsKey(id)) return modelMap.get(id);
      throw new IllegalArgumentException(
          "Model \""
              + id
              + "\" has no Pi mapping. Pass a fully qualified Pi id (\"provider/id\") or add it to the runtime's modelMap.");
    }

    public static List<JsonNode> splitJsonlRecords(String text) {
      var out = new ArrayList<JsonNode>();
      if (text == null) return out;
      for (String line : text.split("\\r?\\n")) {
        String s = line.trim();
        if (s.isEmpty()) continue;
        try {
          out.add(JSON.readTree(s));
        } catch (Exception ignored) {
          // ignore non-JSON log lines
        }
      }
      return out;
    }
  }

  // ---- @molecule/api-ai-embeddings-embeddinggemma, gemini, local ----
  public static final class Embeddings {
    public static final int EMBEDDINGGEMMA_AUDIO_SAMPLE_RATE = 16000;
    public static final String EMBEDDINGGEMMA_DEFAULT_MODEL =
        "onnx-community/embeddinggemma-2-ONNX";
    public static final List<Integer> MATRYOSHKA_DIMENSIONS = List.of(768, 512, 256, 128);
    public static final String GEMINI_EMBEDDINGS_DEFAULT_BASE_URL =
        "https://generativelanguage.googleapis.com/v1beta";
    public static final String GEMINI_EMBEDDINGS_DEFAULT_MODEL = "gemini-embedding-2";

    public static String applyTaskPrefix(String text, String task) {
      if ("retrieval_query".equals(task) || "search_query".equals(task)) {
        return "task: search result | query: " + text;
      }
      return "title: none | text: " + text;
    }

    public static double[] truncateEmbedding(double[] vector, int dim) {
      int len = Math.min(vector.length, Math.max(1, dim));
      double[] slice = Arrays.copyOf(vector, len);
      double norm = 0;
      for (double v : slice) norm += v * v;
      norm = Math.sqrt(norm);
      if (norm > 0) {
        for (int i = 0; i < slice.length; i++) slice[i] /= norm;
      }
      return slice;
    }

    public static double[] embedGemini(String baseUrl, String apiKey, String model, String text)
        throws IOException {
      String base =
          baseUrl == null || baseUrl.isBlank() ? GEMINI_EMBEDDINGS_DEFAULT_BASE_URL : baseUrl;
      String m = model == null || model.isBlank() ? GEMINI_EMBEDDINGS_DEFAULT_MODEL : model;
      URI uri = URI.create(base + "/models/" + m + ":embedContent?key=" + apiKey);
      var body = Map.of("content", Map.of("parts", List.of(Map.of("text", text))));
      JsonNode res = postJson(uri, Map.of(), body);
      var values = res.path("embedding").path("values");
      double[] vec = new double[values.size()];
      for (int i = 0; i < vec.length; i++) vec[i] = values.get(i).asDouble();
      return vec;
    }

    public static double[] embedLocalDeterministic(String text, int dims) {
      double[] vec = new double[Math.max(1, dims)];
      byte[] bytes = Objects.requireNonNullElse(text, "").getBytes(StandardCharsets.UTF_8);
      for (int i = 0; i < bytes.length; i++) {
        vec[i % vec.length] += (bytes[i] & 0xff) / 255.0;
      }
      return truncateEmbedding(vec, dims);
    }
  }

  // ---- @molecule/api-ai-vector-store-pinecone ----
  public static final class PineconeVectorStore {
    private final String host;
    private final String apiKey;

    public PineconeVectorStore(String host, String apiKey) {
      this.host = host.endsWith("/") ? host.substring(0, host.length() - 1) : host;
      this.apiKey = apiKey;
    }

    public JsonNode upsert(String namespace, List<Map<String, Object>> vectors) throws IOException {
      var body = new LinkedHashMap<String, Object>();
      if (namespace != null && !namespace.isEmpty()) body.put("namespace", namespace);
      body.put("vectors", vectors);
      return postJson(URI.create(host + "/vectors/upsert"), Map.of("Api-Key", apiKey), body);
    }

    public JsonNode query(String namespace, double[] vector, int topK) throws IOException {
      var body = new LinkedHashMap<String, Object>();
      if (namespace != null && !namespace.isEmpty()) body.put("namespace", namespace);
      body.put("vector", vector);
      body.put("topK", topK);
      body.put("includeMetadata", true);
      return postJson(URI.create(host + "/query"), Map.of("Api-Key", apiKey), body);
    }

    public JsonNode delete(String namespace, List<String> ids) throws IOException {
      var body = new LinkedHashMap<String, Object>();
      if (namespace != null && !namespace.isEmpty()) body.put("namespace", namespace);
      body.put("ids", ids);
      return postJson(URI.create(host + "/vectors/delete"), Map.of("Api-Key", apiKey), body);
    }
  }

  static JsonNode postJson(URI uri, Map<String, String> headers, Object body) throws IOException {
    var builder =
        HttpRequest.newBuilder(uri)
            .timeout(Duration.ofSeconds(30))
            .header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofByteArray(JSON.writeValueAsBytes(body)));
    headers.forEach(builder::header);
    try {
      var resp = HTTP.send(builder.build(), HttpResponse.BodyHandlers.ofByteArray());
      if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
        throw new IOException(
            "HTTP " + resp.statusCode() + ": " + new String(resp.body(), StandardCharsets.UTF_8));
      }
      return resp.body().length == 0 ? JSON.createObjectNode() : JSON.readTree(resp.body());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IOException("Interrupted", e);
    }
  }
}
