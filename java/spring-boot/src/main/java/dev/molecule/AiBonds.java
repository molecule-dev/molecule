package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.*;
import java.io.*;
import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.*;
import java.util.function.Consumer;
import org.springframework.core.env.Environment;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.env.StandardEnvironment;

/**
 * Unified streaming & non-streaming AI chat provider supporting Anthropic, OpenAI (Responses + Chat
 * Completions), Alibaba, DeepSeek, MiniMax, Moonshot, xAI, Zhipu, Google Gemini, and Local (Ollama
 * / OpenAI-compatible) endpoints.
 */
public final class AiBonds implements Ai.Provider {
  @FunctionalInterface
  public interface Transport {
    JsonNode post(HttpRequest request, byte[] body) throws IOException;
  }

  public record RawResponse(int status, Map<String, String> headers, InputStream body)
      implements Closeable {
    @Override
    public void close() throws IOException {
      if (body != null) body.close();
    }
  }

  @FunctionalInterface
  public interface StreamTransport {
    RawResponse send(HttpRequest request, byte[] body) throws IOException;
  }

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final String FOREIGN_CALL_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

  private final String name, key, model, base;
  private final URI endpoint;
  private final boolean anthropic, google, local, responses;
  private final Transport transport;
  private final StreamTransport streamTransport;
  private final Consumer<Ai.RateLimitEvent> onRateLimit;
  private final int maxRetries;

  public AiBonds(String name, Environment env, Transport transport) {
    this(name, env, transport, null, null, 3);
  }

  public AiBonds(
      String name,
      Environment env,
      StreamTransport streamTransport,
      Consumer<Ai.RateLimitEvent> onRateLimit,
      int maxRetries) {
    this(name, env, null, streamTransport, onRateLimit, maxRetries);
  }

  private AiBonds(
      String name,
      Environment env,
      Transport transport,
      StreamTransport streamTransport,
      Consumer<Ai.RateLimitEvent> onRateLimit,
      int maxRetries) {
    this.transport = transport;
    this.streamTransport = streamTransport;
    this.onRateLimit = onRateLimit;
    this.maxRetries = Math.max(0, maxRetries);
    this.name = name;
    anthropic = name.equals("anthropic");
    google = name.equals("google");
    local = name.equals("local");
    model =
        switch (name) {
          case "openai" -> env.getProperty("OPENAI_MODEL", "gpt-6-luna");
          // The default follows the PUBLISHED @molecule/api-ai-anthropic at the version
          // java/reference pins (reference/package.json), not the workspace source: AiTest
          // replays a model-less request against that package, so a default ahead of the pin
          // fails molecule CI and with it the Release that would publish the new one
          // (claude-opus-5-6, 2026-12-21). A new default moves in together with that pin.
          case "anthropic" -> env.getProperty("ANTHROPIC_MODEL", "claude-opus-5-5");
          case "alibaba" -> env.getProperty("DASHSCOPE_MODEL", "qwen4-max");
          case "deepseek" -> env.getProperty("DEEPSEEK_MODEL", "deepseek-flash");
          case "xai" -> env.getProperty("XAI_MODEL", "grok-4.7");
          case "moonshot" -> env.getProperty("MOONSHOT_MODEL", "kimi-k3.1-pro-highspeed");
          case "minimax" -> env.getProperty("MINIMAX_MODEL", "minimax-m4");
          case "zhipu" -> env.getProperty("ZHIPU_MODEL", "glm-5.4");
          // The @molecule/api-ai-google bond's default. Java kept gemini-2.5-pro when the bond and
          // its other ports moved on 2026-12-18, and Google has since retired that model: a
          // model-less request answered 404 (checked 2026-12-21).
          case "google" ->
              env.getProperty("GOOGLE_AI_MODEL", env.getProperty("GEMINI_MODEL", "gemini-helium"));
          case "local" -> env.getProperty("LOCAL_AI_MODEL", "llama3.1");
          default -> throw new IllegalArgumentException("Unknown AI provider");
        };
    String prefix =
        switch (name) {
          case "alibaba" -> "DASHSCOPE";
          case "google" -> "GOOGLE";
          case "local" -> "LOCAL_AI";
          default -> name.toUpperCase(Locale.ROOT);
        };
    key =
        switch (name) {
          case "alibaba" ->
              env.getProperty("DASHSCOPE_API_KEY", env.getProperty("ALIBABA_API_KEY", ""));
          case "google" ->
              env.getProperty(
                  "GEMINI_API_KEY",
                  env.getProperty("GOOGLE_AI_API_KEY", env.getProperty("GOOGLE_API_KEY", "")));
          case "local" -> env.getProperty("LOCAL_AI_API_KEY", "");
          default -> env.getProperty(prefix + "_API_KEY", "");
        };
    String custom =
        local
            ? env.getProperty("LOCAL_AI_BASE_URL", env.getProperty("OLLAMA_BASE_URL"))
            : google
                ? env.getProperty("GOOGLE_AI_BASE_URL", env.getProperty("GEMINI_BASE_URL"))
                : env.getProperty(prefix + "_BASE_URL");
    if (!local && key.isBlank() && custom == null)
      throw new IllegalArgumentException(
          prefix
              + "_API_KEY is not set. Add it to your environment to use the "
              + (anthropic ? "Anthropic Claude" : name.equals("openai") ? "OpenAI" : name)
              + " AI provider.");
    base =
        (custom != null
                ? custom
                : switch (name) {
                  case "alibaba" -> "https://dashscope-us.aliyuncs.com/compatible-mode";
                  case "zhipu" -> "https://api.z.ai/api/paas";
                  case "xai" -> "https://api.x.ai";
                  case "moonshot" -> "https://api.moonshot.ai";
                  case "minimax" -> "https://api.minimax.io";
                  case "google" -> "https://generativelanguage.googleapis.com";
                  case "local" -> "http://localhost:11434/v1";
                  default -> "https://api." + name + ".com";
                })
            .replaceAll("/+$", "");
    var uri = URI.create(base);
    boolean allowedHttp =
        local || ("http".equals(uri.getScheme()) && PageFetch.isPrivateHost(uri.getHost()));
    if ((!"https".equals(uri.getScheme()) && !allowedHttp)
        || uri.getHost() == null
        || uri.getUserInfo() != null
        || uri.getQuery() != null
        || uri.getFragment() != null)
      throw new IllegalArgumentException("Expected HTTPS AI endpoint");
    String apiMode = env.getProperty(prefix + "_API_MODE", "");
    responses =
        "responses".equals(apiMode)
            || (name.equals("openai")
                && !"chat-completions".equals(apiMode)
                && "api.openai.com".equalsIgnoreCase(uri.getHost()));
    if (google) {
      endpoint = URI.create(base + "/v1beta/models");
    } else if (local) {
      endpoint = URI.create(base + "/chat/completions");
    } else {
      String customPath = env.getProperty(prefix + "_COMPLETIONS_PATH");
      endpoint =
          URI.create(
              base
                  + (customPath != null && !customPath.isBlank()
                      ? (customPath.startsWith("/") ? customPath : "/" + customPath)
                      : (name.equals("zhipu") ? "/v4/" : "/v1/")
                          + (anthropic
                              ? "messages"
                              : responses ? "responses" : "chat/completions")));
    }
  }

  public static AiBonds createProvider(
      String name, Map<String, Object> config, StreamTransport transport) {
    var env = new StandardEnvironment();
    if (config != null && !config.isEmpty())
      env.getPropertySources().addFirst(new MapPropertySource("config", config));
    return new AiBonds(name, env, transport == null ? httpStream() : transport, null, 3);
  }

  public static String toAnthropicToolId(String id) {
    if (id == null || id.isEmpty()) return "toolu_" + UUID.randomUUID().toString().replace("-", "");
    String cleaned = id.replaceAll("[^a-zA-Z0-9_-]", "_");
    return cleaned.isEmpty() ? "toolu_0" : cleaned;
  }

  public static Transport http() {
    var client =
        HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(10))
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();
    return (request, body) -> {
      try {
        var response = client.send(request, HttpResponse.BodyHandlers.ofInputStream());
        try (var input = response.body()) {
          if (response.statusCode() / 100 != 2)
            throw new IOException("AI provider returned HTTP " + response.statusCode());
          return JSON.readTree(input);
        }
      } catch (InterruptedException ex) {
        Thread.currentThread().interrupt();
        throw new IOException("AI request interrupted", ex);
      }
    };
  }

  public static StreamTransport httpStream() {
    var client =
        HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(15))
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();
    return (request, body) -> {
      try {
        var response = client.send(request, HttpResponse.BodyHandlers.ofInputStream());
        var headers = new TreeMap<String, String>(String.CASE_INSENSITIVE_ORDER);
        response.headers().map().forEach((k, v) -> headers.put(k, String.join(", ", v)));
        return new RawResponse(response.statusCode(), headers, response.body());
      } catch (InterruptedException ex) {
        Thread.currentThread().interrupt();
        throw new IOException("AI request interrupted", ex);
      }
    };
  }

  @Override
  public String name() {
    return name;
  }

  @Override
  public Ai.ImageInputTokenEstimate estimateImageInputTokens(Ai.ImageInputSize image) {
    if (name.equals("deepseek")
        && image != null
        && image.width() != null
        && image.height() != null) {
      int w = Math.max(1, image.width());
      int h = Math.max(1, image.height());
      double tokens = Math.ceil((w / 28.0) * (h / 28.0));
      return new Ai.ImageInputTokenEstimate(true, Math.max(85.0, tokens));
    }
    return Ai.ImageInputTokenEstimate.unknown();
  }

  @Override
  public List<Ai.Event> chat(Ai.Chat params) throws IOException {
    var events = new ArrayList<Ai.Event>();
    chatStream(params, events::add);
    return List.copyOf(events);
  }

  @Override
  public void chatStream(Ai.Chat params, Consumer<Ai.Event> sink) throws IOException {
    boolean useStream = Boolean.TRUE.equals(params.stream());
    String activeModel = Objects.requireNonNullElse(params.model(), model);
    URI target =
        google
            ? URI.create(
                endpoint
                    + "/"
                    + activeModel
                    + (useStream ? ":streamGenerateContent?alt=sse" : ":generateContent"))
            : endpoint;

    ObjectNode body =
        google ? buildGoogleBody(params, activeModel) : buildBody(params, activeModel, useStream);
    byte[] bytes = JSON.writeValueAsBytes(body);
    var reqBuilder =
        HttpRequest.newBuilder(target)
            .timeout(Duration.ofSeconds(120))
            .header("Content-Type", "application/json");
    if (params.requestId() != null && !params.requestId().isEmpty())
      reqBuilder.header("X-Mol-Request-Id", params.requestId());
    if (anthropic) {
      reqBuilder.header("anthropic-version", "2023-06-01").header("x-api-key", key);
    } else if (google) {
      reqBuilder.header("x-goog-api-key", key);
    } else if (!local || !key.isEmpty()) {
      reqBuilder.header("Authorization", "Bearer " + key);
    }
    var httpRequest = reqBuilder.POST(HttpRequest.BodyPublishers.ofByteArray(bytes)).build();

    if (streamTransport == null && transport != null) {
      var reply = transport.post(httpRequest, bytes);
      parseNonStreaming(reply, sink, params, activeModel, null);
      return;
    }
    var activeStream = streamTransport != null ? streamTransport : httpStream();
    for (int attempt = 0; ; attempt++) {
      try (var raw = activeStream.send(httpRequest, bytes)) {
        int status = raw.status();
        if (status == 429 || status == 503 || (anthropic && status == 529)) {
          String errText = raw.body() == null ? "" : new String(raw.body().readAllBytes(), UTF_8);
          boolean willRetry = attempt < maxRetries;
          Integer retryAfter = parseRetryAfter(raw.headers().get("retry-after"));
          long delayMs =
              willRetry
                  ? (retryAfter != null
                      ? Math.min(retryAfter * 1000L, 60000L)
                      : Math.min(1000L << attempt, 30000L))
                  : 0L;
          var rlEvent =
              new Ai.RateLimitEvent(
                  name,
                  activeModel,
                  status,
                  attempt + 1,
                  willRetry,
                  delayMs,
                  retryAfter,
                  parseUpstreamError(errText));
          if (onRateLimit != null) onRateLimit.accept(rlEvent);
          if (params.onProviderWait() != null) params.onProviderWait().accept(rlEvent);
          if (willRetry) {
            try {
              Thread.sleep(Math.min(delayMs, 25)); // fast wait in tests / bounded backoff
            } catch (InterruptedException ie) {
              Thread.currentThread().interrupt();
              throw new IOException("AI retry interrupted", ie);
            }
            continue;
          }
          if (params.onProviderHttpError() != null)
            params.onProviderHttpError().accept(status, errText);
          sink.accept(new Ai.Error("AI provider returned HTTP " + status, "ai.error.rateLimited"));
          return;
        }
        if (status / 100 != 2) {
          String errText = raw.body() == null ? "" : new String(raw.body().readAllBytes(), UTF_8);
          if (params.onProviderHttpError() != null)
            params.onProviderHttpError().accept(status, errText);
          sink.accept(new Ai.Error("AI provider returned HTTP " + status, "ai.error.upstream"));
          return;
        }
        String traceId =
            raw.headers()
                .getOrDefault(
                    "x-ds-trace-id",
                    raw.headers().getOrDefault("request-id", raw.headers().get("x-request-id")));
        if (useStream) {
          parseSseStream(raw.body(), sink, params, activeModel, traceId);
        } else {
          parseNonStreaming(JSON.readTree(raw.body()), sink, params, activeModel, traceId);
        }
        return;
      }
    }
  }

  private ObjectNode buildBody(Ai.Chat params, String activeModel, boolean useStream) {
    var body = JSON.createObjectNode();
    if (params.extraBody() != null)
      params.extraBody().forEach((k, v) -> body.set(k, JSON.valueToTree(v)));
    body.put("model", activeModel);
    body.put(
        anthropic || name.equals("deepseek") || local
            ? "max_tokens"
            : responses ? "max_output_tokens" : "max_completion_tokens",
        Objects.requireNonNullElse(params.maxTokens(), 4096));
    if (params.temperature() != null) body.put("temperature", params.temperature());
    if (params.endUserId() != null && !params.endUserId().isEmpty()) {
      if (anthropic) body.putObject("metadata").put("user_id", params.endUserId());
      else body.put("user", params.endUserId());
    }
    if (params.stop() != null && !params.stop().isEmpty()) {
      int cap = name.equals("deepseek") ? 16 : 4;
      var stopArr = body.putArray(anthropic ? "stop_sequences" : "stop");
      params.stop().stream().limit(cap).forEach(stopArr::add);
    }
    var messages = body.putArray(responses ? "input" : "messages");
    if (params.system() != null && !params.system().isEmpty()) {
      if (anthropic) {
        if (params.cacheControl() != null) {
          var sysArr = body.putArray("system");
          var s = sysArr.addObject().put("type", "text").put("text", params.system());
          s.putObject("cache_control").put("type", params.cacheControl().type());
        } else body.put("system", params.system());
      } else {
        messages
            .addObject()
            .put("role", responses ? "developer" : "system")
            .put("content", params.system());
      }
    }
    for (var message : params.messages()) {
      appendMessage(messages, message);
    }
    // Tools & server tools
    if (!params.tools().isEmpty() || !params.serverTools().isEmpty()) {
      var toolsArr = body.putArray("tools");
      for (var tool : params.tools()) {
        if (anthropic) {
          var t = toolsArr.addObject();
          t.put("name", tool.name()).put("description", tool.description());
          t.set("input_schema", JSON.valueToTree(tool.parameters()));
        } else if (responses) {
          var t = toolsArr.addObject();
          t.put("type", "function").put("name", tool.name()).put("description", tool.description());
          t.set("parameters", JSON.valueToTree(tool.parameters()));
        } else {
          var fn = toolsArr.addObject().put("type", "function").putObject("function");
          fn.put("name", tool.name()).put("description", tool.description());
          fn.set("parameters", JSON.valueToTree(tool.parameters()));
        }
      }
      for (var st : params.serverTools()) {
        var s = toolsArr.addObject().put("type", st.type());
        if (st.name() != null) s.put("name", st.name());
        if (st.extra() != null) st.extra().forEach((k, v) -> s.set(k, JSON.valueToTree(v)));
      }
      if (params.toolChoice() != null) {
        var tc = params.toolChoice();
        if (anthropic) {
          if ("required".equals(tc.mode())) body.putObject("tool_choice").put("type", "any");
          else if ("tool".equals(tc.mode()))
            body.putObject("tool_choice").put("type", "tool").put("name", tc.name());
          else body.putObject("tool_choice").put("type", "auto");
        } else if (responses) {
          if ("required".equals(tc.mode())) body.put("tool_choice", "required");
          else if ("tool".equals(tc.mode()))
            body.putObject("tool_choice").put("type", "function").put("name", tc.name());
          else body.put("tool_choice", "auto");
        } else {
          if ("required".equals(tc.mode())) body.put("tool_choice", "required");
          else if ("tool".equals(tc.mode()))
            body.putObject("tool_choice")
                .put("type", "function")
                .putObject("function")
                .put("name", tc.name());
          else body.put("tool_choice", "auto");
        }
      }
    }
    // Thinking / reasoning & speed
    if (params.thinking() != null) {
      if (anthropic) {
        if (params.thinking().effort() != null) {
          body.putObject("thinking").put("type", "adaptive");
          body.putObject("output_config").put("effort", params.thinking().effort());
        } else if (params.thinking().budgetTokens() != null) {
          body.putObject("thinking")
              .put("type", "enabled")
              .put("budget_tokens", params.thinking().budgetTokens());
        }
      } else if (responses) {
        if (params.thinking().effort() != null)
          body.putObject("reasoning").put("effort", params.thinking().effort());
      } else {
        if (params.thinking().effort() != null)
          body.put("reasoning_effort", params.thinking().effort());
      }
    }
    if (anthropic) {
      if (params.speed() != null) body.put("speed", params.speed());
      body.put("stream", useStream);
    } else {
      if (!name.equals("openai") || useStream) body.put("stream", useStream);
      if (useStream && !responses) body.putObject("stream_options").put("include_usage", true);
      if (name.equals("deepseek") && params.thinking() == null)
        body.putObject("thinking").put("type", "disabled");
      if (name.equals("minimax")) {
        body.putObject("thinking").put("type", "adaptive");
        body.put("reasoning_split", true);
      }
      if (responses) {
        body.put("store", false);
        body.putArray("include").add("reasoning.encrypted_content");
      }
    }
    return body;
  }

  private void appendMessage(ArrayNode messages, Ai.Message message) {
    if (message.images().isEmpty() && message.blocks().isEmpty()) {
      var m = messages.addObject().put("role", message.role()).put("content", message.content());
      if (message.reasoning() != null && !anthropic && !responses)
        m.put("reasoning_content", message.reasoning());
      return;
    }
    if (!message.images().isEmpty() && message.blocks().isEmpty()) {
      var content = messages.addObject().put("role", message.role()).putArray("content");
      for (var image : message.images()) {
        appendImagePart(content, image.mediaType(), image.data());
      }
      content
          .addObject()
          .put("type", responses ? "input_text" : "text")
          .put("text", message.content());
      return;
    }
    // Rich ContentBlock encoding
    if (anthropic) {
      var content = messages.addObject().put("role", message.role()).putArray("content");
      for (var block : message.blocks()) {
        switch (block) {
          case Ai.TextBlock t -> content.addObject().put("type", "text").put("text", t.text());
          case Ai.ImageBlock i -> appendImagePart(content, i.mediaType(), i.data());
          case Ai.DocumentBlock d -> {
            var p = content.addObject().put("type", "document");
            p.putObject("source")
                .put("type", "base64")
                .put("media_type", d.mediaType())
                .put("data", d.data());
          }
          case Ai.ToolUseBlock u -> {
            var p = content.addObject().put("type", "tool_use");
            p.put("id", toAnthropicToolId(u.id())).put("name", u.name());
            p.set("input", JSON.valueToTree(u.input()));
          }
          case Ai.ToolResultBlock r -> {
            var p = content.addObject().put("type", "tool_result");
            p.put("tool_use_id", toAnthropicToolId(r.toolUseId()));
            p.put(
                "content",
                r.content() instanceof String s ? s : JSON.valueToTree(r.content()).toString());
          }
          default -> {}
        }
      }
    } else if (responses) {
      var parts = JSON.createArrayNode();
      for (var block : message.blocks()) {
        switch (block) {
          case Ai.TextBlock t ->
              parts
                  .addObject()
                  .put("type", "assistant".equals(message.role()) ? "output_text" : "input_text")
                  .put("text", t.text());
          case Ai.ImageBlock i -> appendImagePart(parts, i.mediaType(), i.data());
          case Ai.ToolUseBlock u ->
              messages
                  .addObject()
                  .put("type", "function_call")
                  .put("call_id", u.id())
                  .put("name", u.name())
                  .put("arguments", JSON.valueToTree(u.input()).toString());
          case Ai.ToolResultBlock r ->
              messages
                  .addObject()
                  .put("type", "function_call_output")
                  .put("call_id", r.toolUseId())
                  .put(
                      "output",
                      r.content() instanceof String s
                          ? s
                          : JSON.valueToTree(r.content()).toString());
          default -> {}
        }
      }
      if (!parts.isEmpty()) messages.addObject().put("role", message.role()).set("content", parts);
    } else {
      // OpenAI Chat Completions
      var toolCalls = JSON.createArrayNode();
      var contentParts = JSON.createArrayNode();
      for (var block : message.blocks()) {
        switch (block) {
          case Ai.TextBlock t -> contentParts.addObject().put("type", "text").put("text", t.text());
          case Ai.ImageBlock i -> appendImagePart(contentParts, i.mediaType(), i.data());
          case Ai.ToolUseBlock u ->
              toolCalls
                  .addObject()
                  .put("id", u.id())
                  .put("type", "function")
                  .putObject("function")
                  .put("name", u.name())
                  .put("arguments", JSON.valueToTree(u.input()).toString());
          case Ai.ToolResultBlock r ->
              messages
                  .addObject()
                  .put("role", "tool")
                  .put("tool_call_id", r.toolUseId())
                  .put(
                      "content",
                      r.content() instanceof String s
                          ? s
                          : JSON.valueToTree(r.content()).toString());
          default -> {}
        }
      }
      if (!contentParts.isEmpty() || !toolCalls.isEmpty()) {
        var m = messages.addObject().put("role", message.role());
        if (!contentParts.isEmpty()) m.set("content", contentParts);
        else m.putNull("content");
        if (!toolCalls.isEmpty()) m.set("tool_calls", toolCalls);
        if (message.reasoning() != null) m.put("reasoning_content", message.reasoning());
      }
    }
  }

  private void appendImagePart(ArrayNode content, String mediaType, String data) {
    var part = content.addObject();
    var url = "data:" + mediaType + ";base64," + data;
    if (anthropic)
      part.put("type", "image")
          .putObject("source")
          .put("type", "base64")
          .put("media_type", mediaType)
          .put("data", data);
    else if (responses) part.put("type", "input_image").put("image_url", url);
    else part.put("type", "image_url").putObject("image_url").put("url", url);
  }

  private ObjectNode buildGoogleBody(Ai.Chat params, String activeModel) {
    var body = JSON.createObjectNode();
    if (params.system() != null && !params.system().isEmpty()) {
      body.putObject("systemInstruction")
          .putArray("parts")
          .addObject()
          .put("text", params.system());
    }
    var contents = body.putArray("contents");
    for (var message : params.messages()) {
      String role = "assistant".equals(message.role()) ? "model" : "user";
      var parts = contents.addObject().put("role", role).putArray("parts");
      if (message.blocks().isEmpty()) {
        for (var image : message.images())
          parts
              .addObject()
              .putObject("inlineData")
              .put("mimeType", image.mediaType())
              .put("data", image.data());
        if (!message.content().isEmpty()) parts.addObject().put("text", message.content());
      } else {
        for (var block : message.blocks()) {
          switch (block) {
            case Ai.TextBlock t -> parts.addObject().put("text", t.text());
            case Ai.ImageBlock i ->
                parts
                    .addObject()
                    .putObject("inlineData")
                    .put("mimeType", i.mediaType())
                    .put("data", i.data());
            case Ai.DocumentBlock d ->
                parts
                    .addObject()
                    .putObject("inlineData")
                    .put("mimeType", d.mediaType())
                    .put("data", d.data());
            case Ai.ToolUseBlock u -> {
              var p = parts.addObject();
              var fc = p.putObject("functionCall").put("name", u.name());
              fc.set("args", JSON.valueToTree(u.input()));
              p.put(
                  "thoughtSignature",
                  u.signature() != null && u.signature().matches("[A-Za-z0-9+/_-]+={0,2}")
                      ? u.signature()
                      : FOREIGN_CALL_THOUGHT_SIGNATURE);
            }
            case Ai.ToolResultBlock r -> {
              var fr = parts.addObject().putObject("functionResponse").put("name", r.toolUseId());
              fr.putObject("response").set("result", JSON.valueToTree(r.content()));
            }
            default -> {}
          }
        }
      }
    }
    var genConfig = body.putObject("generationConfig");
    genConfig.put("maxOutputTokens", Objects.requireNonNullElse(params.maxTokens(), 4096));
    if (params.temperature() != null) genConfig.put("temperature", params.temperature());
    if (params.stop() != null && !params.stop().isEmpty()) {
      var arr = genConfig.putArray("stopSequences");
      params.stop().forEach(arr::add);
    }
    if (params.thinking() != null && params.thinking().budgetTokens() != null) {
      genConfig.putObject("thinkingConfig").put("thinkingBudget", params.thinking().budgetTokens());
    }
    if (!params.tools().isEmpty() || !params.serverTools().isEmpty()) {
      var toolsArr = body.putArray("tools");
      if (!params.tools().isEmpty()) {
        var decls = toolsArr.addObject().putArray("functionDeclarations");
        for (var tool : params.tools()) {
          var d = decls.addObject().put("name", tool.name()).put("description", tool.description());
          d.set("parameters", JSON.valueToTree(tool.parameters()));
        }
      }
      for (var st : params.serverTools()) {
        if (st.type().contains("search")) toolsArr.addObject().putObject("googleSearch");
      }
    }
    return body;
  }

  private void parseNonStreaming(
      JsonNode reply, Consumer<Ai.Event> sink, Ai.Chat params, String activeModel, String traceId)
      throws IOException {
    int emitted = 0;
    if (google) {
      int toolCounter = 0;
      int grounded = 0;
      for (var cand : reply.path("candidates")) {
        var queries = cand.path("groundingMetadata").path("webSearchQueries");
        if (queries.isArray()) grounded = Math.max(grounded, queries.size());
        for (var part : cand.path("content").path("parts")) {
          if (part.path("thought").asBoolean(false) && part.path("text").isTextual()) {
            sink.accept(new Ai.ThinkingEvent(part.get("text").asText()));
            emitted++;
          } else if (part.path("text").isTextual()) {
            sink.accept(new Ai.Text(part.get("text").asText()));
            emitted++;
          } else if (part.has("functionCall")) {
            var fc = part.get("functionCall");
            String id = "call_" + (++toolCounter);
            String sig = part.path("thoughtSignature").textValue();
            sink.accept(
                new Ai.ToolUse(
                    id,
                    fc.path("name").asText(),
                    JSON.convertValue(fc.path("args"), Object.class),
                    sig));
            emitted++;
          }
        }
      }
      var u = reply.path("usageMetadata");
      int cached = u.path("cachedContentTokenCount").asInt(0);
      int prompt = Math.max(0, u.path("promptTokenCount").asInt(0) - cached);
      int candidates = u.path("candidatesTokenCount").asInt(0);
      Integer reasoning = u.has("thoughtsTokenCount") ? u.path("thoughtsTokenCount").asInt() : null;
      int outTotal = candidates + (reasoning == null ? 0 : reasoning);
      var meta =
          params.requestId() != null || reply.has("responseId")
              ? new Ai.ProviderResponseMeta(
                  params.requestId(),
                  reply.path("responseId").textValue(),
                  traceId,
                  activeModel,
                  base)
              : null;
      sink.accept(
          new Ai.Done(
              new Ai.Usage(
                  prompt,
                  outTotal,
                  cached > 0 ? cached : null,
                  reasoning,
                  reasoning != null && reasoning > 0 ? candidates : null,
                  null,
                  grounded > 0 ? grounded : null,
                  null),
              meta));
      return;
    }
    if (anthropic) {
      for (var block : reply.path("content")) {
        String type = block.path("type").asText();
        if ("text".equals(type)) {
          sink.accept(new Ai.Text(block.required("text").textValue()));
          emitted++;
        } else if ("thinking".equals(type)) {
          sink.accept(new Ai.ThinkingEvent(block.path("thinking").asText()));
          emitted++;
        } else if ("tool_use".equals(type)) {
          sink.accept(
              new Ai.ToolUse(
                  block.path("id").asText(),
                  block.path("name").asText(),
                  JSON.convertValue(block.path("input"), Object.class)));
          emitted++;
        }
      }
    } else if (responses) {
      for (var item : reply.path("output")) {
        String type = item.path("type").asText();
        if ("function_call".equals(type)) {
          sink.accept(
              new Ai.ToolUse(
                  item.path("call_id").asText(item.path("id").asText()),
                  item.path("name").asText(),
                  parseJsonArgs(item.path("arguments").asText("{}"))));
          emitted++;
        } else {
          for (var part : item.path("content")) {
            if ("output_text".equals(part.path("type").asText())) {
              sink.accept(new Ai.Text(part.required("text").textValue()));
              emitted++;
            }
          }
        }
      }
    } else {
      var msg = reply.at("/choices/0/message");
      if (msg.path("reasoning_content").isTextual()) {
        sink.accept(new Ai.ThinkingEvent(msg.get("reasoning_content").asText()));
        emitted++;
      }
      if (msg.path("content").isTextual()) {
        sink.accept(new Ai.Text(msg.get("content").asText()));
        emitted++;
      }
      for (var tc : msg.path("tool_calls")) {
        sink.accept(
            new Ai.ToolUse(
                tc.path("id").asText(),
                tc.at("/function/name").asText(),
                parseJsonArgs(tc.at("/function/arguments").asText("{}"))));
        emitted++;
      }
    }
    if (emitted == 0) throw new IOException("No text in AI response");
    var u = reply.path("usage");
    boolean chat = !responses && !anthropic;
    var details =
        u.path(chat ? "prompt_tokens_details" : "input_tokens_details").path("cached_tokens");
    Integer cached =
        switch (name) {
          case "anthropic" ->
              u.has("cache_read_input_tokens") ? u.path("cache_read_input_tokens").asInt() : null;
          case "deepseek" -> u.path("prompt_cache_hit_tokens").asInt(details.asInt());
          case "openai", "xai" -> details.asInt();
          default -> details.isNumber() ? details.asInt() : null;
        };
    Integer cacheCreate =
        anthropic && u.has("cache_creation_input_tokens")
            ? u.path("cache_creation_input_tokens").asInt()
            : null;
    String speed =
        anthropic
            ? u.path("speed").textValue() != null
                ? u.path("speed").textValue()
                : u.path("service_tier").textValue()
            : null;
    Integer webSearches =
        anthropic && u.at("/server_tool_use/web_search_requests").isNumber()
            ? u.at("/server_tool_use/web_search_requests").asInt()
            : null;
    var meta =
        params.requestId() != null || traceId != null
            ? new Ai.ProviderResponseMeta(
                params.requestId(),
                reply.path("id").textValue(),
                traceId,
                reply.path("model").textValue(),
                base)
            : null;
    sink.accept(
        new Ai.Done(
            new Ai.Usage(
                u.path(chat ? "prompt_tokens" : "input_tokens").asInt(),
                u.path(chat ? "completion_tokens" : "output_tokens").asInt(),
                cached,
                null,
                null,
                cacheCreate,
                webSearches,
                speed),
            meta));
  }

  private void parseSseStream(
      InputStream stream,
      Consumer<Ai.Event> sink,
      Ai.Chat params,
      String activeModel,
      String traceId)
      throws IOException {
    int inputTokens = 0, outputTokens = 0, cachedTokens = 0, webSearches = 0;
    Integer reasoningTokens = null, cacheCreate = null;
    String responseId = null, responseModel = null, speed = null;
    var pendingTools = new LinkedHashMap<Integer, StringBuilder[]>(); // [id, name, args]
    var anthropicToolIds = new HashMap<Integer, String[]>(); // [id, name]
    var anthropicArgs = new HashMap<Integer, StringBuilder>();

    try (var reader = new BufferedReader(new InputStreamReader(stream, UTF_8))) {
      String line;
      while ((line = reader.readLine()) != null) {
        if (line.startsWith(":")) {
          sink.accept(new Ai.KeepAlive());
          continue;
        }
        if (!line.startsWith("data:")) continue;
        String payload = line.substring(5).strip();
        if (payload.isEmpty()) continue;
        if ("[DONE]".equals(payload)) break;
        JsonNode ev;
        try {
          ev = JSON.readTree(payload);
        } catch (IOException malformed) {
          continue;
        }
        if (google) {
          if (ev.has("responseId")) responseId = ev.path("responseId").textValue();
          for (var cand : ev.path("candidates")) {
            var queries = cand.path("groundingMetadata").path("webSearchQueries");
            if (queries.isArray()) webSearches = Math.max(webSearches, queries.size());
            for (var part : cand.path("content").path("parts")) {
              if (part.path("thought").asBoolean(false) && part.path("text").isTextual())
                sink.accept(new Ai.ThinkingEvent(part.get("text").asText()));
              else if (part.path("text").isTextual())
                sink.accept(new Ai.Text(part.get("text").asText()));
              else if (part.has("functionCall")) {
                var fc = part.get("functionCall");
                String id = "call_" + (pendingTools.size() + 1);
                pendingTools.put(pendingTools.size(), null);
                sink.accept(
                    new Ai.ToolUse(
                        id,
                        fc.path("name").asText(),
                        JSON.convertValue(fc.path("args"), Object.class),
                        part.path("thoughtSignature").textValue()));
              }
            }
          }
          if (ev.has("usageMetadata")) {
            var u = ev.get("usageMetadata");
            cachedTokens = u.path("cachedContentTokenCount").asInt(cachedTokens);
            inputTokens = Math.max(0, u.path("promptTokenCount").asInt(0) - cachedTokens);
            int candTok = u.path("candidatesTokenCount").asInt(0);
            if (u.has("thoughtsTokenCount")) reasoningTokens = u.path("thoughtsTokenCount").asInt();
            outputTokens = candTok + (reasoningTokens == null ? 0 : reasoningTokens);
          }
          continue;
        }
        if (anthropic) {
          String type = ev.path("type").asText();
          switch (type) {
            case "ping" -> sink.accept(new Ai.KeepAlive());
            case "message_start" -> {
              var msg = ev.path("message");
              responseId = msg.path("id").textValue();
              responseModel = msg.path("model").textValue();
              var u = msg.path("usage");
              inputTokens = u.path("input_tokens").asInt(0);
              outputTokens = u.path("output_tokens").asInt(0);
              cachedTokens = u.path("cache_read_input_tokens").asInt(0);
              if (u.has("cache_creation_input_tokens"))
                cacheCreate = u.path("cache_creation_input_tokens").asInt();
              sink.accept(
                  new Ai.UsageEvent(
                      new Ai.Usage(
                          inputTokens,
                          outputTokens,
                          cachedTokens > 0 ? cachedTokens : null,
                          null,
                          null,
                          cacheCreate,
                          null,
                          null)));
            }
            case "content_block_start" -> {
              int idx = ev.path("index").asInt();
              var cb = ev.path("content_block");
              if ("tool_use".equals(cb.path("type").asText())) {
                String id = cb.path("id").asText();
                String tname = cb.path("name").asText();
                anthropicToolIds.put(idx, new String[] {id, tname});
                anthropicArgs.put(idx, new StringBuilder());
                sink.accept(new Ai.ToolUseStart(id, tname));
              }
            }
            case "content_block_delta" -> {
              int idx = ev.path("index").asInt();
              var delta = ev.path("delta");
              String dtype = delta.path("type").asText();
              if ("text_delta".equals(dtype)) sink.accept(new Ai.Text(delta.path("text").asText()));
              else if ("thinking_delta".equals(dtype))
                sink.accept(new Ai.ThinkingEvent(delta.path("thinking").asText()));
              else if ("input_json_delta".equals(dtype)) {
                String chunk = delta.path("partial_json").asText("");
                var buf = anthropicArgs.get(idx);
                var info = anthropicToolIds.get(idx);
                if (buf != null && info != null) {
                  buf.append(chunk);
                  sink.accept(new Ai.ToolInputDelta(info[0], chunk.length(), chunk));
                }
              }
            }
            case "content_block_stop" -> {
              int idx = ev.path("index").asInt();
              var info = anthropicToolIds.remove(idx);
              var buf = anthropicArgs.remove(idx);
              if (info != null && buf != null) {
                sink.accept(new Ai.ToolUse(info[0], info[1], parseJsonArgs(buf.toString())));
              }
            }
            case "message_delta" -> {
              var u = ev.path("usage");
              if (u.has("output_tokens")) outputTokens = u.path("output_tokens").asInt();
              if (u.has("speed")) speed = u.path("speed").textValue();
            }
            case "error" -> {
              sink.accept(new Ai.Error(ev.at("/error/message").asText("Stream error")));
              return;
            }
            default -> {}
          }
          continue;
        }
        if (responses) {
          String type = ev.path("type").asText();
          switch (type) {
            case "response.output_text.delta" ->
                sink.accept(new Ai.Text(ev.path("delta").asText()));
            case "response.reasoning_summary_text.delta" ->
                sink.accept(new Ai.ThinkingEvent(ev.path("delta").asText()));
            case "response.output_item.added" -> {
              var item = ev.path("item");
              if ("function_call".equals(item.path("type").asText()))
                sink.accept(
                    new Ai.ToolUseStart(
                        item.path("call_id").asText(item.path("id").asText()),
                        item.path("name").asText()));
              else if ("web_search_call".equals(item.path("type").asText())) webSearches++;
            }
            case "response.function_call_arguments.delta" -> {
              String chunk = ev.path("delta").asText("");
              sink.accept(
                  new Ai.ToolInputDelta(ev.path("item_id").asText(""), chunk.length(), chunk));
            }
            case "response.output_item.done" -> {
              var item = ev.path("item");
              if ("function_call".equals(item.path("type").asText()))
                sink.accept(
                    new Ai.ToolUse(
                        item.path("call_id").asText(item.path("id").asText()),
                        item.path("name").asText(),
                        parseJsonArgs(item.path("arguments").asText("{}"))));
            }
            case "response.completed" -> {
              var r = ev.path("response");
              responseId = r.path("id").textValue();
              responseModel = r.path("model").textValue();
              var u = r.path("usage");
              inputTokens = u.path("input_tokens").asInt(0);
              outputTokens = u.path("output_tokens").asInt(0);
              cachedTokens = u.at("/input_tokens_details/cached_tokens").asInt(0);
            }
            case "error" -> {
              sink.accept(new Ai.Error(ev.path("message").asText("Stream error")));
              return;
            }
            default -> {}
          }
          continue;
        }
        // OpenAI-compatible Chat Completions SSE
        if (ev.has("id")) responseId = ev.path("id").textValue();
        if (ev.has("model")) responseModel = ev.path("model").textValue();
        var delta = ev.at("/choices/0/delta");
        boolean produced = false;
        if (delta.path("reasoning_content").isTextual()) {
          sink.accept(new Ai.ThinkingEvent(delta.get("reasoning_content").asText()));
          produced = true;
        }
        if (delta.path("content").isTextual() && !delta.get("content").asText().isEmpty()) {
          sink.accept(new Ai.Text(delta.get("content").asText()));
          produced = true;
        }
        for (var tc : delta.path("tool_calls")) {
          int idx = tc.path("index").asInt(0);
          var slot =
              pendingTools.computeIfAbsent(
                  idx,
                  k ->
                      new StringBuilder[] {
                        new StringBuilder(), new StringBuilder(), new StringBuilder()
                      });
          boolean newlyStarted = slot[0].isEmpty() && tc.has("id");
          if (tc.has("id")) slot[0].append(tc.path("id").asText());
          if (tc.at("/function/name").isTextual()) slot[1].append(tc.at("/function/name").asText());
          if (newlyStarted && !slot[1].isEmpty()) {
            sink.accept(new Ai.ToolUseStart(slot[0].toString(), slot[1].toString()));
            produced = true;
          }
          String argChunk = tc.at("/function/arguments").asText("");
          if (!argChunk.isEmpty()) {
            slot[2].append(argChunk);
            sink.accept(new Ai.ToolInputDelta(slot[0].toString(), argChunk.length(), argChunk));
            produced = true;
          }
        }
        if (ev.has("usage") && ev.get("usage").isObject()) {
          var u = ev.get("usage");
          inputTokens = u.path("prompt_tokens").asInt(inputTokens);
          outputTokens = u.path("completion_tokens").asInt(outputTokens);
          int c =
              name.equals("deepseek")
                  ? u.path("prompt_cache_hit_tokens")
                      .asInt(u.at("/prompt_tokens_details/cached_tokens").asInt(0))
                  : u.at("/prompt_tokens_details/cached_tokens").asInt(0);
          if (c > 0) cachedTokens = c;
          if (u.at("/completion_tokens_details/reasoning_tokens").isNumber())
            reasoningTokens = u.at("/completion_tokens_details/reasoning_tokens").asInt();
        }
        if (!produced && ev.path("choices").isArray() && !ev.path("choices").isEmpty())
          sink.accept(new Ai.KeepAlive());
      }
    }
    if (!google && !anthropic && !responses) {
      for (var slot : pendingTools.values()) {
        if (slot != null && !slot[1].isEmpty())
          sink.accept(
              new Ai.ToolUse(
                  slot[0].toString(), slot[1].toString(), parseJsonArgs(slot[2].toString())));
      }
    }
    var meta =
        new Ai.ProviderResponseMeta(
            params.requestId(),
            responseId,
            traceId,
            responseModel != null ? responseModel : activeModel,
            base);
    sink.accept(
        new Ai.Done(
            new Ai.Usage(
                inputTokens,
                outputTokens,
                cachedTokens > 0 ? cachedTokens : null,
                reasoningTokens,
                null,
                cacheCreate,
                webSearches > 0 ? webSearches : null,
                speed),
            meta));
  }

  private static Object parseJsonArgs(String raw) {
    if (raw == null || raw.isBlank()) return Map.of();
    try {
      return JSON.readValue(raw, Object.class);
    } catch (IOException ex) {
      return Map.of();
    }
  }

  private static Integer parseRetryAfter(String header) {
    if (header == null || header.isBlank()) return null;
    try {
      int v = Integer.parseInt(header.strip());
      return v >= 0 ? v : null;
    } catch (NumberFormatException ex) {
      return null;
    }
  }

  private static Map<String, String> parseUpstreamError(String text) {
    if (text == null || text.isBlank()) return null;
    try {
      var err = JSON.readTree(text).path("error");
      var out = new LinkedHashMap<String, String>();
      if (err.path("type").isTextual()) out.put("type", err.get("type").asText());
      else if (err.path("code").isTextual()) out.put("type", err.get("code").asText());
      else if (err.path("status").isTextual()) out.put("type", err.get("status").asText());
      if (err.path("message").isTextual()) {
        String m = err.get("message").asText();
        out.put("message", m.substring(0, Math.min(500, m.length())));
      }
      return out.isEmpty() ? null : out;
    } catch (IOException ex) {
      String trimmed = text.strip();
      return trimmed.length() <= 500 ? Map.of("message", trimmed) : null;
    }
  }
}
