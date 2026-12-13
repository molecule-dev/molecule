package dev.molecule;

import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.annotation.JsonInclude;
import java.io.IOException;
import java.util.*;
import java.util.function.Consumer;

/** One AI selection policy per application registry, supporting streaming, tools, and reasoning. */
public final class Ai {
  public record Image(String mediaType, String data) {}

  public sealed interface ContentBlock
      permits TextBlock,
          ImageBlock,
          DocumentBlock,
          AudioBlock,
          VideoBlock,
          ToolUseBlock,
          ToolResultBlock {
    String type();
  }

  public record TextBlock(String text) implements ContentBlock {
    public String type() {
      return "text";
    }
  }

  public record ImageBlock(String mediaType, String data) implements ContentBlock {
    public String type() {
      return "image";
    }
  }

  public record DocumentBlock(String mediaType, String data, String filename)
      implements ContentBlock {
    public String type() {
      return "document";
    }
  }

  public record AudioBlock(String mediaType, String data) implements ContentBlock {
    public String type() {
      return "audio";
    }
  }

  public record VideoBlock(String mediaType, String data) implements ContentBlock {
    public String type() {
      return "video";
    }
  }

  public record ToolUseBlock(String id, String name, Object input, String signature)
      implements ContentBlock {
    public ToolUseBlock(String id, String name, Object input) {
      this(id, name, input, null);
    }

    public String type() {
      return "tool_use";
    }
  }

  public record ToolResultBlock(String toolUseId, Object content) implements ContentBlock {
    public String type() {
      return "tool_result";
    }
  }

  public record Message(
      String role,
      String content,
      List<Image> images,
      List<ContentBlock> blocks,
      String reasoning) {
    public Message(String role, String content) {
      this(role, content, List.of(), List.of(), null);
    }

    public Message(String role, String content, List<Image> images) {
      this(role, content, images, List.of(), null);
    }

    public static Message ofBlocks(String role, List<ContentBlock> blocks) {
      return new Message(role, "", List.of(), blocks, null);
    }

    public static Message assistantWithReasoning(
        String content, List<ContentBlock> blocks, String reasoning) {
      return new Message(
          "assistant", Objects.requireNonNullElse(content, ""), List.of(), blocks, reasoning);
    }

    @com.fasterxml.jackson.annotation.JsonValue
    public Map<String, Object> wire() {
      if (images.isEmpty() && blocks.isEmpty()) return Map.of("role", role, "content", content);
      var parts = new ArrayList<Map<String, Object>>();
      for (var image : images)
        parts.add(Map.of("type", "image", "mediaType", image.mediaType(), "data", image.data()));
      if (!images.isEmpty()) parts.add(Map.of("type", "text", "text", content));
      for (var block : blocks) {
        switch (block) {
          case TextBlock t -> parts.add(Map.of("type", "text", "text", t.text()));
          case ImageBlock i ->
              parts.add(Map.of("type", "image", "mediaType", i.mediaType(), "data", i.data()));
          case DocumentBlock d -> {
            var m = new LinkedHashMap<String, Object>();
            m.put("type", "document");
            m.put("mediaType", d.mediaType());
            m.put("data", d.data());
            if (d.filename() != null) m.put("filename", d.filename());
            parts.add(m);
          }
          case AudioBlock a ->
              parts.add(Map.of("type", "audio", "mediaType", a.mediaType(), "data", a.data()));
          case VideoBlock v ->
              parts.add(Map.of("type", "video", "mediaType", v.mediaType(), "data", v.data()));
          case ToolUseBlock u -> {
            var m = new LinkedHashMap<String, Object>();
            m.put("type", "tool_use");
            m.put("id", u.id());
            m.put("name", u.name());
            m.put("input", u.input());
            if (u.signature() != null) m.put("signature", u.signature());
            parts.add(m);
          }
          case ToolResultBlock r ->
              parts.add(
                  Map.of(
                      "type", "tool_result", "tool_use_id", r.toolUseId(), "content", r.content()));
        }
      }
      var result = new LinkedHashMap<String, Object>();
      result.put("role", role);
      result.put("content", parts);
      if (reasoning != null) result.put("reasoning", reasoning);
      return result;
    }

    public Message {
      if (!Set.of("user", "assistant", "system").contains(role))
        throw new IllegalArgumentException("Invalid role");
      Objects.requireNonNull(content);
      images = images == null ? List.of() : List.copyOf(images);
      blocks = blocks == null ? List.of() : List.copyOf(blocks);
    }
  }

  @FunctionalInterface
  public interface ToolExecutor {
    Object execute(Object input) throws Exception;
  }

  public record Tool(
      String name, String description, Map<String, Object> parameters, ToolExecutor execute) {
    public Tool(String name, String description, Map<String, Object> parameters) {
      this(name, description, parameters, null);
    }
  }

  public record ServerTool(String type, String name, Map<String, Object> extra) {
    public ServerTool(String type, String name) {
      this(type, name, Map.of());
    }
  }

  public record Thinking(String type, Integer budgetTokens, String effort) {
    public static Thinking enabled(int budgetTokens) {
      return new Thinking("enabled", budgetTokens, null);
    }

    public static Thinking withEffort(String effort) {
      return new Thinking("enabled", null, effort);
    }
  }

  public record CacheControl(String type) {
    public static CacheControl ephemeral() {
      return new CacheControl("ephemeral");
    }
  }

  public record ToolChoice(String mode, String name) {
    public static ToolChoice auto() {
      return new ToolChoice("auto", null);
    }

    public static ToolChoice required() {
      return new ToolChoice("required", null);
    }

    public static ToolChoice tool(String name) {
      return new ToolChoice("tool", name);
    }
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record ProviderResponseMeta(
      String requestId, String responseId, String traceId, String model, String endpoint) {}

  public record RateLimitEvent(
      String provider,
      String model,
      int status,
      int attempt,
      boolean willRetry,
      long retryInMs,
      Integer retryAfterSeconds,
      Map<String, String> upstreamError) {}

  public record StreamStallEvent(
      String provider,
      String model,
      String phase,
      long stallMs,
      int attempt,
      boolean willRetry,
      int streamedChars,
      int keepAlives) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Chat(
      List<Message> messages,
      String system,
      String model,
      Integer maxTokens,
      Double temperature,
      @JsonInclude(JsonInclude.Include.NON_EMPTY) List<Tool> tools,
      @JsonInclude(JsonInclude.Include.NON_EMPTY) List<ServerTool> serverTools,
      Boolean stream,
      Thinking thinking,
      String speed,
      CacheControl cacheControl,
      ToolChoice toolChoice,
      @JsonInclude(JsonInclude.Include.NON_EMPTY) List<String> stop,
      String endUserId,
      String requestId,
      @JsonInclude(JsonInclude.Include.NON_EMPTY) Map<String, Object> extraBody,
      @JsonIgnore Consumer<RateLimitEvent> onProviderWait,
      @JsonIgnore java.util.function.BiConsumer<Integer, String> onProviderHttpError) {
    public Chat(List<Message> messages, String system, String model, Integer maxTokens) {
      this(messages, system, model, maxTokens, null);
    }

    public Chat(
        List<Message> messages,
        String system,
        String model,
        Integer maxTokens,
        Double temperature) {
      this(
          messages,
          system,
          model,
          maxTokens,
          temperature,
          List.of(),
          List.of(),
          null,
          null,
          null,
          null,
          null,
          List.of(),
          null,
          null,
          Map.of(),
          null,
          null);
    }

    public Chat {
      messages = List.copyOf(messages);
      tools = tools == null ? List.of() : List.copyOf(tools);
      serverTools = serverTools == null ? List.of() : List.copyOf(serverTools);
      stop = stop == null ? List.of() : List.copyOf(stop);
      extraBody = extraBody == null ? Map.of() : Map.copyOf(extraBody);
    }
  }

  public sealed interface Event
      permits Text,
          ThinkingEvent,
          ToolUse,
          ToolUseStart,
          ToolInputDelta,
          UsageEvent,
          Done,
          Error,
          KeepAlive {
    String type();
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Error(String message, String errorKey) implements Event {
    public Error(String message) {
      this(message, null);
    }

    public String type() {
      return "error";
    }
  }

  public record Text(String content) implements Event {
    public String type() {
      return "text";
    }
  }

  public record ThinkingEvent(String content) implements Event {
    public String type() {
      return "thinking";
    }
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record ToolUse(String id, String name, Object input, String signature) implements Event {
    public ToolUse(String id, String name, Object input) {
      this(id, name, input, null);
    }

    public String type() {
      return "tool_use";
    }
  }

  public record ToolUseStart(String id, String name) implements Event {
    public String type() {
      return "tool_use_start";
    }
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record ToolInputDelta(String id, int chars, String text) implements Event {
    public String type() {
      return "tool_input_delta";
    }
  }

  public record UsageEvent(Usage usage) implements Event {
    public String type() {
      return "usage";
    }
  }

  public record KeepAlive() implements Event {
    public String type() {
      return "keep_alive";
    }
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Usage(
      int inputTokens,
      int outputTokens,
      Integer cacheReadInputTokens,
      Integer reasoningOutputTokens,
      Integer meteredOutputTokens,
      Integer cacheCreationInputTokens,
      Integer webSearchRequests,
      String speed) {
    public Usage(int inputTokens, int outputTokens, Integer cacheReadInputTokens) {
      this(inputTokens, outputTokens, cacheReadInputTokens, null, null, null, null, null);
    }
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Done(Usage usage, ProviderResponseMeta provider) implements Event {
    public Done(Usage usage) {
      this(usage, null);
    }

    public String type() {
      return "done";
    }
  }

  public record ImageInputSize(String model, String mediaType, Integer width, Integer height) {
    public ImageInputSize(String model, String mediaType) {
      this(model, mediaType, null, null);
    }
  }

  public record ImageInputTokenEstimate(boolean known, Double upperBoundTokens) {
    public static ImageInputTokenEstimate unknown() {
      return new ImageInputTokenEstimate(false, null);
    }
  }

  public static ImageInputTokenEstimate estimateImageInputTokens(
      Provider provider, ImageInputSize image) {
    var estimate = provider == null ? null : provider.estimateImageInputTokens(image);
    if (estimate == null
        || !estimate.known
        || estimate.upperBoundTokens == null
        || !Double.isFinite(estimate.upperBoundTokens)
        || estimate.upperBoundTokens < 0) return ImageInputTokenEstimate.unknown();
    return estimate;
  }

  public interface Provider {
    default ImageInputTokenEstimate estimateImageInputTokens(ImageInputSize image) {
      return ImageInputTokenEstimate.unknown();
    }

    String name();

    List<Event> chat(Chat params) throws IOException;

    default void chatStream(Chat params, Consumer<Event> consumer) throws IOException {
      for (var event : chat(params)) consumer.accept(event);
    }
  }

  private final BondRegistry registry;

  public Ai(BondRegistry registry) {
    this.registry = registry;
    registry.expectBond("ai");
  }

  public synchronized void setProvider(String name, Provider provider) {
    synchronized (registry) {
      registry.bond("ai", name, provider);
      registry.promoteIfAbsent("ai", provider);
    }
  }

  public synchronized void setProvider(Provider provider) {
    registry.bond("ai", provider);
  }

  public Optional<Provider> getProviderByName(String name) {
    return registry.get("ai", name, Provider.class);
  }

  public Map<String, Provider> getAllProviders() {
    return registry.getAll("ai", Provider.class);
  }

  public synchronized Optional<Provider> getProvider() {
    var singleton = registry.get("ai", Provider.class);
    var all = getAllProviders();
    if (singleton.isPresent())
      return registry.promoted("ai") && all.size() > 1 ? Optional.empty() : singleton;
    return all.size() == 1 ? all.values().stream().findFirst() : Optional.empty();
  }

  public boolean hasProvider() {
    return getProvider().isPresent();
  }

  public boolean hasProvider(String name) {
    return name == null || name.isEmpty() ? hasProvider() : getProviderByName(name).isPresent();
  }

  public synchronized Provider requireProvider() {
    return getProvider()
        .orElseThrow(
            () ->
                new IllegalStateException(
                    getAllProviders().size() > 1
                        ? "Multiple named AI providers are bonded and no default was set. Use getProviderByName(name) to select one."
                        : "AI provider not configured. Bond an AI provider first."));
  }
}
