package dev.molecule;

import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.*;
import org.springframework.core.env.Environment;

/** Non-streaming text adapter. Transport is injectable for deterministic wire tests. */
public final class AiBonds implements Ai.Provider {
  @FunctionalInterface
  public interface Transport {
    JsonNode post(HttpRequest request, byte[] body) throws IOException;
  }

  private static final ObjectMapper JSON = new ObjectMapper();
  private final String name, key, model;
  private final URI endpoint;
  private final boolean anthropic, responses;
  private final Transport transport;

  public AiBonds(String name, Environment env, Transport transport) {
    this.transport = transport;
    this.name = name;
    anthropic = name.equals("anthropic");
    model =
        switch (name) {
          case "openai" -> "gpt-6-luna";
          case "anthropic" -> "claude-opus-5-5";
          case "alibaba" -> "qwen4-max";
          case "deepseek" -> "deepseek-flash";
          case "xai" -> "grok-4.7";
          case "moonshot" -> "kimi-k3.1-pro-highspeed";
          case "minimax" -> "minimax-m4";
          case "zhipu" -> "glm-5.4";
          default -> throw new IllegalArgumentException("Unknown AI provider");
        };
    String prefix = name.equals("alibaba") ? "DASHSCOPE" : name.toUpperCase(Locale.ROOT);
    key =
        env.getProperty(
            prefix + "_API_KEY",
            name.equals("alibaba") ? env.getProperty("ALIBABA_API_KEY", "") : "");
    String custom = env.getProperty(prefix + "_BASE_URL");
    if (key.isBlank() && custom == null)
      throw new IllegalArgumentException(
          prefix
              + "_API_KEY is not set. Add it to your environment to use the "
              + (anthropic ? "Anthropic Claude" : name.equals("openai") ? "OpenAI" : name)
              + " AI provider.");
    String base =
        custom != null
            ? custom
            : switch (name) {
              case "alibaba" -> "https://dashscope-us.aliyuncs.com/compatible-mode";
              case "zhipu" -> "https://api.z.ai/api/paas";
              case "xai" -> "https://api.x.ai";
              case "moonshot" -> "https://api.moonshot.ai";
              case "minimax" -> "https://api.minimax.io";
              default -> "https://api." + name + ".com";
            };
    var uri = URI.create(base);
    if (!"https".equals(uri.getScheme())
        || uri.getHost() == null
        || uri.getUserInfo() != null
        || uri.getQuery() != null
        || uri.getFragment() != null)
      throw new IllegalArgumentException("Expected HTTPS AI endpoint");
    responses = name.equals("openai") && "api.openai.com".equalsIgnoreCase(uri.getHost());
    endpoint =
        URI.create(
            base.replaceAll("/+$", "")
                + (name.equals("zhipu") ? "/v4/" : "/v1/")
                + (anthropic ? "messages" : responses ? "responses" : "chat/completions"));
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

  @Override
  public String name() {
    return name;
  }

  @Override
  public List<Ai.Event> chat(Ai.Chat params) throws IOException {
    var request =
        HttpRequest.newBuilder(endpoint)
            .timeout(Duration.ofSeconds(120))
            .header("Content-Type", "application/json");
    var body = JSON.createObjectNode();
    body.put("model", Objects.requireNonNullElse(params.model(), model));
    body.put(
        anthropic || name.equals("deepseek")
            ? "max_tokens"
            : responses ? "max_output_tokens" : "max_completion_tokens",
        Objects.requireNonNullElse(params.maxTokens(), 4096));
    if (params.temperature() != null) body.put("temperature", params.temperature());
    var messages = body.putArray(responses ? "input" : "messages");
    if (params.system() != null && !params.system().isEmpty()) {
      if (anthropic) body.put("system", params.system());
      else
        messages
            .addObject()
            .put("role", responses ? "developer" : "system")
            .put("content", params.system());
    }
    for (var message : params.messages()) {
      if (message.images().isEmpty()) {
        messages.add(JSON.valueToTree(message));
        continue;
      }
      var content = messages.addObject().put("role", message.role()).putArray("content");
      for (var image : message.images()) {
        var part = content.addObject();
        var url = "data:" + image.mediaType() + ";base64," + image.data();
        if (anthropic)
          part.put("type", "image")
              .putObject("source")
              .put("type", "base64")
              .put("media_type", image.mediaType())
              .put("data", image.data());
        else if (responses) part.put("type", "input_image").put("image_url", url);
        else part.put("type", "image_url").putObject("image_url").put("url", url);
      }
      content
          .addObject()
          .put("type", responses ? "input_text" : "text")
          .put("text", message.content());
    }
    if (anthropic) {
      request.header("anthropic-version", "2023-06-01").header("x-api-key", key);
      body.put("stream", false);
    } else {
      request.header("Authorization", "Bearer " + key);
      if (!name.equals("openai")) body.put("stream", false);
      if (name.equals("deepseek")) body.putObject("thinking").put("type", "disabled");
      if (name.equals("minimax")) {
        body.putObject("thinking").put("type", "adaptive");
        body.put("reasoning_split", true);
      }
      if (responses) {
        body.put("store", false);
        body.putArray("include").add("reasoning.encrypted_content");
      }
    }
    byte[] bytes = JSON.writeValueAsBytes(body);
    var reply =
        transport.post(request.POST(HttpRequest.BodyPublishers.ofByteArray(bytes)).build(), bytes);
    var events = new ArrayList<Ai.Event>();
    if (anthropic) {
      for (var block : reply.path("content"))
        if ("text".equals(block.path("type").asText()))
          events.add(new Ai.Text(block.required("text").textValue()));
    } else if (responses) {
      for (var item : reply.path("output"))
        for (var part : item.path("content"))
          if ("output_text".equals(part.path("type").asText()))
            events.add(new Ai.Text(part.required("text").textValue()));
    } else if (reply.at("/choices/0/message/content").isTextual())
      events.add(new Ai.Text(reply.at("/choices/0/message/content").textValue()));
    if (events.isEmpty()) throw new IOException("No text in AI response");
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
    events.add(
        new Ai.Done(
            new Ai.Usage(
                u.path(chat ? "prompt_tokens" : "input_tokens").asInt(),
                u.path(chat ? "completion_tokens" : "output_tokens").asInt(),
                cached)));
    return List.copyOf(events);
  }
}
