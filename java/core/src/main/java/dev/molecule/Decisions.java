package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.*;
import java.util.*;
import java.util.function.*;
import java.util.stream.Collectors;

public final class Decisions {
  private static final ObjectMapper JSON = new ObjectMapper();

  private Decisions() {}

  public record Image(String mimeType, String data) {}

  public record Question(String type, String instructions, JsonNode criteria) {}

  public record Input(
      JsonNode state,
      Map<String, Question> questions,
      List<Image> images,
      String model,
      Double minConfidence) {}

  public record Usage(double inputTokens, double outputTokens) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Result(Map<String, ObjectNode> answers, String model, Usage usage) {}

  public interface Provider {
    String name();

    Result decide(Input input) throws IOException, InterruptedException;
  }

  public static NamedProviders<Provider> providers(BondRegistry registry) {
    return new NamedProviders<>(registry, NamedProviders.Category.AI_DECISIONS, Provider.class);
  }

  public enum Service {
    liquid_d1("Liquid d1", "https://api.liquid.ai", "d1", 0),
    intern_decision("Intern-Decision", "http://127.0.0.1:7860", null, 62),
    jeff("Jeff", "http://localhost:8000", "jeff-latest", 26),
    jev("Jev", "https://api.typesafe.ai", "jev-latest", 0),
    kev("Kev", "http://localhost:8008", "kev-latest", 255),
    laya("Laya", "http://localhost:8000", null, 0);

    public String key() {
      return name().replace('_', '-');
    }

    final String label, base, model;
    final int max;

    Service(String label, String base, String model, int max) {
      this.label = label;
      this.base = base;
      this.model = model;
      this.max = max;
    }
  }

  public record Config(
      String baseUrl,
      String apiKey,
      String model,
      Integer maxOptions,
      Integer timeoutMs,
      Supplier<Map<String, String>> headers) {
    @Override
    public String toString() {
      return "Config[redacted]";
    }
  }

  public static final class Failure extends IOException {
    @Serial private static final long serialVersionUID = 1L;
    public final int status;

    Failure(String text, int status) {
      super(text);
      this.status = status;
    }
  }

  private static boolean present(String value) {
    return value != null && !value.isEmpty();
  }

  public static ObjectNode toWireQuestions(Map<String, Question> input) {
    var result = JSON.createObjectNode();
    input.forEach(
        (id, q) -> {
          var item = result.putObject(id);
          item.put("instructions", q.instructions());
          switch (q.type()) {
            case "choice", "score" -> {
              item.put("type", q.type());
              if (q.criteria() != null) item.set("criteria", q.criteria());
            }
            case "yesNo" -> {
              item.put("type", "noul");
              if (q.criteria() != null) {
                var values = JSON.createObjectNode();
                for (String key : List.of("yes", "no"))
                  if (present(q.criteria().path(key).textValue()))
                    values.set(key.equals("yes") ? "true" : "false", q.criteria().get(key));
                if (!values.isEmpty()) item.set("criteria", values);
              }
            }
            default ->
                throw new IllegalArgumentException(
                    "ai-decisions: question \"" + id + "\" has unknown type \"" + q.type() + "\"");
          }
        });
    return result;
  }

  private static double num(JsonNode n) {
    return n.isNumber() && Double.isFinite(n.asDouble()) ? n.asDouble() : 0;
  }

  private static double clamp(double value) {
    return Math.clamp(value, 0, 1);
  }

  public static ObjectNode fromWireAnswer(String id, Question q, JsonNode wire, Double min) {
    if (wire == null || !wire.isContainerNode())
      throw new IllegalArgumentException(
          "ai-decisions: the provider returned no answer for question \"" + id + "\"");
    var answer = JSON.createObjectNode().put("type", q.type());
    var values = wire.path("probabilities");
    double confidence;
    if (q.type().equals("choice")) {
      var probabilities = answer.putObject("probabilities");
      String top = "";
      for (var field : q.criteria().properties()) {
        String label = field.getKey();
        double score = clamp(num(values.path(label)));
        if (probabilities.isEmpty() || score > probabilities.path(top).asDouble()) top = label;
        probabilities.put(label, score);
      }
      String choice = wire.path("choice").textValue();
      if (choice == null || !probabilities.has(choice)) choice = top;
      answer.put("choice", choice);
      confidence = probabilities.path(choice).asDouble();
    } else if (q.type().equals("score")) {
      var probabilities = answer.putArray("probabilities");
      int level = 0;
      double expected = 0;
      for (int i = 0; i < q.criteria().size(); i++) {
        double score =
            clamp(num(values.isArray() ? values.path(i) : values.path(Integer.toString(i))));
        probabilities.add(score);
        if (score > probabilities.path(level).asDouble()) level = i;
        expected += score * i;
      }
      var score = wire.path("score");
      answer.put(
          "score",
          score.isNumber() && Double.isFinite(score.asDouble()) ? score.asDouble() : expected);
      answer.put("level", level);
      confidence = probabilities.path(level).asDouble();
    } else {
      var value = wire.path("noul");
      if (!value.isNumber() || !Double.isFinite(value.asDouble()))
        throw new IllegalArgumentException(
            "ai-decisions: the provider's answer to \"" + id + "\" has no noul probability");
      double p = clamp(value.asDouble());
      answer.put("probability", p);
      answer.put("answer", p >= .5);
      confidence = Math.max(p, 1 - p);
    }
    answer.put("confidence", confidence);
    if (min != null) answer.put("lowConfidence", confidence < min);
    return answer;
  }

  public static Result fromWireResponse(
      Map<String, Question> questions, JsonNode body, Double min) {
    var answers = new LinkedHashMap<String, ObjectNode>();
    questions.forEach(
        (id, q) -> answers.put(id, fromWireAnswer(id, q, body.path("answers").path(id), min)));
    var usage = body.path("usage");
    return new Result(
        answers,
        body.path("model").textValue(),
        body.hasNonNull("usage")
            ? new Usage(num(usage.path("input_tokens")), num(usage.path("output_tokens")))
            : null);
  }

  private static final Set<Integer> RETRYABLE = Set.of(429, 502, 503, 504, 529);

  private static String detail(Service service, String text, int status) {
    String fallback = text.isEmpty() || text.length() >= 300 ? "HTTP " + status : text;
    try {
      var body = JSON.readTree(text);
      var value = body.path("detail");
      if (value.isTextual()) return value.textValue();
      if (value.isArray()
          && (service == Service.jeff
              || service == Service.kev
              || service == Service.intern_decision)) {
        var messages = new StringJoiner("; ");
        for (var error : value) {
          var loc = new StringJoiner(".");
          if (error.path("loc").isArray()) for (var key : error.get("loc")) loc.add(key.asText());
          messages.add(
              java.util.stream.Stream.of(loc.toString(), error.path("msg").asText(""))
                  .filter(Decisions::present)
                  .collect(Collectors.joining(": ")));
        }
        return messages.toString();
      }
      return body.at("/error/message").asText(fallback);
    } catch (IOException ignored) {
      return fallback;
    }
  }

  public static final class SystemOne implements Provider {
    private final Service service;
    private final Config config;
    private final Http http;
    private final String base, model;
    private final int max;

    private final String endpoint;
    private final boolean hosted;

    public SystemOne(Service service, Config config, Http http) {
      this(service, config, http, null);
    }

    public SystemOne(Service service, Config config, Http http, String selfHosted) {
      this.service = service;
      this.config = config;
      this.http = http;
      base = (present(config.baseUrl) ? config.baseUrl : service.base).replaceFirst("/+$", "");
      hosted = !present(selfHosted);
      endpoint =
          switch (service) {
            case liquid_d1 ->
                present(selfHosted)
                    ? selfHosted.replaceFirst("/+$", "") + "/v1/systemone"
                    : base + "/decisions/v1/systemone";
            case intern_decision -> base + "/v1/decisions";
            default -> base + "/v1/systemone";
          };
      model =
          config.model == null
                  || config.model.isEmpty() && (service == Service.jeff || service == Service.kev)
              ? service.model
              : config.model;
      max = Objects.requireNonNullElse(config.maxOptions, service.max);
    }

    public String name() {
      return service.key();
    }

    private void limits(Input input) {
      if (input.state == null || input.state.isNull())
        throw new IllegalArgumentException("ai-decisions: decide() requires a `state`");
      if (input.questions == null || input.questions.isEmpty())
        throw new IllegalArgumentException("ai-decisions: decide() requires at least one question");
      var images = input.images == null ? List.<Image>of() : input.images;
      String prefix = "ai-decisions-" + name() + ": ";
      if (service == Service.intern_decision || service == Service.liquid_d1) {
        boolean liquid = service == Service.liquid_d1;
        if (liquid
            && !images.isEmpty()
            && "d1:free".equals(Objects.requireNonNullElse(input.model, model)))
          throw new IllegalArgumentException(
              prefix
                  + "model 'd1:free' does not accept images (it is text-only); use model 'd1', or self-host d1-3B with LIQUID_DECISIONS_URL.");
        if (!liquid && input.questions.size() > 16)
          throw new IllegalArgumentException(
              prefix
                  + input.questions.size()
                  + " questions passed; Intern-Decision answers at most 16 per request. Split them across calls.");
        input.questions.forEach(
            (id, q) -> {
              int size = q.criteria == null ? 0 : q.criteria.size();
              if (liquid && q.type.equals("score") && (size < 2 || size > 10))
                throw new IllegalArgumentException(
                    prefix
                        + "score question \""
                        + id
                        + "\" has "
                        + size
                        + " levels; d1 answers 2–10, lowest first.");
              if (!liquid && !q.type.equals("yesNo") && (size < 1 || size > 62))
                throw new IllegalArgumentException(
                    prefix
                        + "question \""
                        + id
                        + "\" has "
                        + size
                        + " options; Intern-Decision answers 1–62.");
            });
        if (images.size() > 8)
          throw new IllegalArgumentException(
              prefix
                  + images.size()
                  + " images passed; the "
                  + (liquid ? "API" : "service")
                  + " accepts at most 8.");
        long total = 0;
        for (var image : images) {
          if (!Set.of("image/jpeg", "image/png", "image/webp", "image/gif")
              .contains(image.mimeType))
            throw new IllegalArgumentException(
                prefix
                    + "image type \""
                    + image.mimeType
                    + "\" is not supported; use "
                    + (liquid ? "image/jpeg, image/png" : "image/png, image/jpeg")
                    + ", image/webp, image/gif.");
          if (liquid && !present(image.data))
            throw new IllegalArgumentException(
                prefix + "each image needs base64 `data` (no `data:` URL prefix).");
          if (!liquid) {
            var clean = image.data.replaceAll("\\s+", "");
            long bytes =
                clean.length() * 3L / 4 - (clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0);
            if (bytes < 1 || bytes > 12 * 1024 * 1024)
              throw new IllegalArgumentException(
                  prefix + "each image must be 1 byte to 12 MB (got " + bytes + " bytes).");
            total += bytes;
          }
        }
        if (total > 32 * 1024 * 1024)
          throw new IllegalArgumentException(
              prefix
                  + "images total "
                  + total
                  + " bytes; the service accepts at most 32 MB per request.");
        if (liquid && hosted && !present(config.apiKey))
          throw new IllegalArgumentException(
              prefix
                  + "LIQUID_API_KEY is not set. Create a key at console.liquid.ai (Dashboard > API Keys), or set LIQUID_DECISIONS_URL to a llama-server running d1 (llama-server -hf LiquidAI/d1-3B-GGUF:Q8_0) to self-host without a key.");
        return;
      }
      if (service != Service.jeff && !images.isEmpty())
        throw new IllegalArgumentException(
            prefix
                + service.label
                + " reads text only, so `images` is not supported. Bond @molecule/api-ai-decisions-intern-decision or @molecule/api-ai-decisions-llm (over a vision model) to ask about images.");
      if (service == Service.jev && !present(config.apiKey))
        throw new IllegalStateException(
            prefix
                + "TYPESAFE_API_KEY is not set. Create a key at typesafe.ai, or bond @molecule/api-ai-decisions-laya to self-host.");
      if (service == Service.jeff || service == Service.kev)
        input.questions.forEach(
            (id, q) -> {
              int size = q.criteria == null ? 0 : q.criteria.size();
              String description = prefix + "question \"" + id + "\" has " + size;
              if (q.type.equals("choice") && (size < 1 || size > max))
                throw new IllegalArgumentException(
                    description
                        + " options; "
                        + service.label
                        + " answers 1–"
                        + max
                        + ". Shortlist the options first, or split the question.");
              int min = service == Service.jeff ? 2 : 1, upper = service == Service.jeff ? 10 : max;
              if (q.type.equals("score") && (size < min || size > upper))
                throw new IllegalArgumentException(
                    description
                        + " score levels; "
                        + service.label
                        + " answers "
                        + min
                        + "–"
                        + upper
                        + ".");
            });
      if (images.size() > 4)
        throw new IllegalArgumentException(
            prefix + images.size() + " images passed; jeff-serve accepts at most 4.");
      for (var image : images)
        if (!Set.of("image/png", "image/jpeg", "image/webp").contains(image.mimeType))
          throw new IllegalArgumentException(
              prefix
                  + "image type \""
                  + image.mimeType
                  + "\" is not supported; use image/png, image/jpeg, image/webp.");
    }

    public Result decide(Input input) throws IOException, InterruptedException {
      limits(input);
      var request = JSON.createObjectNode();
      String selected =
          input.model == null
                  || input.model.isEmpty() && (service == Service.jeff || service == Service.kev)
              ? model
              : input.model;
      if (service != Service.intern_decision && (service != Service.laya || present(selected)))
        request.put("model", selected);
      request.set("state", input.state);
      request.set("questions", toWireQuestions(input.questions));
      if (input.images != null && !input.images.isEmpty()) {
        var images = request.putArray("images");
        for (var image : input.images)
          if (service == Service.liquid_d1)
            images.addObject().put("content_type", image.mimeType).put("base64", image.data);
          else if (service == Service.intern_decision)
            images.addObject().put("type", image.mimeType).put("data", image.data);
          else images.add("data:" + image.mimeType + ";base64," + image.data);
      }
      var baseHeaders = new LinkedHashMap<String, String>();
      baseHeaders.put("content-type", "application/json");
      if (present(config.apiKey)) baseHeaders.put("authorization", "Bearer " + config.apiKey);
      if (config.headers != null && service != Service.liquid_d1)
        baseHeaders.putAll(config.headers.get());
      for (int attempt = 0; ; attempt++) {
        var headers = new LinkedHashMap<>(baseHeaders);
        var options = new HashMap<String, Object>();
        options.put("headers", headers);
        options.put("responseType", "text");
        if (service == Service.kev)
          options.put("timeout", Objects.requireNonNullElse(config.timeoutMs, 120000));
        if (service == Service.liquid_d1) {
          if (config.headers != null) headers.putAll(config.headers.get());
          options.put("timeout", Objects.requireNonNullElse(config.timeoutMs, 30000));
        }
        Http.Response response;
        try {
          response = http.post(endpoint, request, options);
        } catch (Http.Failure ex) {
          if (ex.response == null) throw ex;
          response = ex.response;
        }
        int status = response.status();
        String text =
            response.data() instanceof String raw ? raw : JSON.writeValueAsString(response.data());
        if (status >= 200 && status < 300) {
          JsonNode parsed;
          try {
            parsed = JSON.readTree(text);
          } catch (IOException malformed) {
            if (service == Service.liquid_d1)
              throw new Failure(
                  service.label
                      + " decision request failed (502): 2xx response with a non-JSON body (HTTP "
                      + status
                      + "): "
                      + Objects.requireNonNullElse(malformed.getMessage(), "invalid JSON"),
                  502);
            throw malformed;
          }
          return fromWireResponse(input.questions, parsed, input.minConfidence);
        }
        if (!RETRYABLE.contains(status) || attempt >= 3)
          throw new Failure(
              service.label
                  + " decision request failed ("
                  + status
                  + "): "
                  + detail(service, text, status),
              status);
        double seconds;
        try {
          seconds = Double.parseDouble(response.headers().getOrDefault("retry-after", "0"));
        } catch (NumberFormatException ignored) {
          seconds = 0;
        }
        Thread.sleep(
            Double.isFinite(seconds) && seconds > 0
                ? (long) Math.min(10000, seconds * 1000)
                : 250L << attempt);
      }
    }
  }
}
