package dev.molecule;

import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.net.URI;
import java.util.*;

/** Text and image classification independent of an application's policy decisions. */
public interface ContentClassifier {
  record Options(List<String> categories, Double threshold, String mimeType) {}

  record Category(String category, double score, boolean flagged) {}

  record Result(boolean flagged, List<Category> categories) {}

  String name();

  Result check(String content, Options options);

  Result checkImage(byte[] image, Options options);

  static ContentClassifier require(BondRegistry registry) {
    return new ContentModeration<>(registry, Object.class, ContentClassifier.class)
        .requireClassifier();
  }

  static ContentClassifier hosted(Broker broker) {
    return new ContentClassifier() {
      public String name() {
        return "molecule";
      }

      public Result check(String content, Options opts) {
        return request("check", Map.of("content", content), opts);
      }

      public Result checkImage(byte[] image, Options opts) {
        if (image.length > Broker.limit("moderation", "maxImageBytes"))
          throw Broker.large(
              "The image is " + image.length + " bytes. " + Broker.hint("moderation", 413));
        return request(
            "check-image",
            Map.of("image", Base64.getEncoder().encodeToString(image), "mimeType", mime(opts)),
            opts);
      }

      private Result request(String operation, Map<String, String> input, Options opts) {
        var fields = new LinkedHashMap<String, Object>(input);
        if (opts != null) {
          if (opts.categories() != null && !opts.categories().isEmpty())
            fields.put("categories", opts.categories());
          if (opts.threshold() != null)
            fields.put(
                "threshold",
                opts.threshold() == Math.rint(opts.threshold())
                        && Math.abs(opts.threshold()) <= Integer.MAX_VALUE
                    ? (Number) opts.threshold().intValue()
                    : opts.threshold());
        }
        var r = broker.post("moderation", "moderation/" + operation, fields, 30000);
        if (!r.path("flagged").isBoolean() || !r.path("categories").isArray())
          throw new Broker.Failure(
              "The service returned an invalid moderation result.",
              502,
              "hostedServices.error.invalidResponse");
        return Broker.decode(r, Result.class);
      }
    };
  }

  private static String mime(Options opts) {
    return opts == null || opts.mimeType() == null ? "image/jpeg" : opts.mimeType();
  }

  final class Failure extends IllegalStateException {
    @Serial private static final long serialVersionUID = 1L;
    public final int status;

    Failure(String message, int status) {
      super(message);
      this.status = status;
    }
  }

  static Result toModerationResult(JsonNode entry, Options options) {
    var out = new ArrayList<Category>();
    var filter = options == null ? null : options.categories();
    var threshold = options == null ? null : options.threshold();
    for (var e : entry.path("category_scores").properties()) {
      var name = e.getKey();
      if (filter != null && !filter.isEmpty() && !filter.contains(name)) continue;
      double value = e.getValue().doubleValue();
      if (!e.getValue().isNumber() || !Double.isFinite(value) || value < 0 || value > 1)
        throw new Failure("The moderation response has an invalid category score.", 200);
      out.add(
          new Category(
              name,
              value,
              threshold == null
                  ? Boolean.TRUE.equals(entry.path("categories").path(name).booleanValue())
                  : value >= threshold));
    }
    out.sort(Comparator.comparingDouble(Category::score).reversed());
    return new Result(out.stream().anyMatch(Category::flagged), out);
  }

  static ContentClassifier openAi(Http http, String key, String url, String model, int timeoutMs) {
    String base = url == null ? "https://api.openai.com" : url.replaceFirst("/+$", "");
    return new ContentClassifier() {
      public String name() {
        return "openai";
      }

      public Result check(String content, Options opts) {
        return request(Map.of("type", "text", "text", content), opts);
      }

      public Result checkImage(byte[] image, Options opts) {
        return request(
            Map.of(
                "type",
                "image_url",
                "image_url",
                Map.of(
                    "url",
                    "data:" + mime(opts) + ";base64," + Base64.getEncoder().encodeToString(image))),
            opts);
      }

      private Result request(Map<String, Object> input, Options opts) {
        if (key == null || key.isEmpty()) throw new Failure("OPENAI_API_KEY is not set.", 401);
        String failed = "OpenAI moderation request failed.";
        Http.Response res;
        try {
          var path =
              URI.create(base).getPath().endsWith("/v1") ? "/moderations" : "/v1/moderations";
          res =
              http.post(
                  base + path,
                  Map.of(
                      "model",
                      model == null ? "omni-moderation-latest" : model,
                      "input",
                      List.of(input)),
                  Map.of(
                      "headers",
                      Map.of("authorization", "Bearer " + key, "content-type", "application/json"),
                      "timeout",
                      timeoutMs,
                      "redirect",
                      "manual"));
        } catch (Http.Failure e) {
          throw new Failure(failed, e.response == null ? 0 : e.response.status());
        } catch (IOException | IllegalArgumentException e) {
          throw new Failure(failed, 0);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          throw new Failure(failed, 0);
        }
        if (res.status() < 200 || res.status() >= 300 || res.data() == null)
          throw new Failure(
              failed, res.data() == null && res.status() / 100 == 2 ? 0 : res.status());
        var entry = new ObjectMapper().valueToTree(res.data()).path("results").path(0);
        if (!entry.isObject())
          throw new Failure("OpenAI moderation returned no result.", res.status());
        if (!entry.path("categories").isObject() || !entry.path("category_scores").isObject())
          throw new Failure("OpenAI moderation returned no scores.", res.status());
        return toModerationResult(entry, opts);
      }
    };
  }
}
