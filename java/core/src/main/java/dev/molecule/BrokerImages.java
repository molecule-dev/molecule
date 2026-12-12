package dev.molecule;

import static dev.molecule.Broker.*;

import java.util.*;

public final class BrokerImages implements ImagePipeline.Generator {
  private final Broker broker;
  private static final String NAME = "ai-image-generation";

  public BrokerImages(Broker broker) {
    this.broker = broker;
  }

  public record Request(
      String prompt,
      Double n,
      String model,
      String size,
      String quality,
      String style,
      String responseFormat) {}

  public record Generated(String base64, String revisedPrompt, Long seed) {}

  public record Response(List<Generated> images, String model) {}

  public String name() {
    return "molecule";
  }

  public List<ImagePipeline.Image> generate(ImagePipeline.Parameters params) {
    return generate(
            new Request(
                params.prompt(), null, params.model(), params.size(), null, params.style(), null))
        .images()
        .stream()
        .map(item -> new ImagePipeline.Image(null, item.base64(), item.revisedPrompt()))
        .toList();
  }

  private static void validate(String key, String field, String value) {
    if (value == null) return;
    var choices = Broker.choices(NAME, field);
    if (!choices.contains(value))
      throw invalid(
          "\""
              + key
              + "\" must be one of: "
              + String.join(", ", choices)
              + (key.equals("quality")
                  ? " — \"auto\" is not served because it has no published per-image price."
                  : "."));
  }

  public Response generate(Request request) {
    String prompt = request.prompt();
    if (prompt == null || prompt.isBlank())
      throw new Failure("The prompt must be non-empty text.", 400, null);
    if (prompt.length() > limit(NAME, "maxPromptChars"))
      throw large("The prompt is " + prompt.length() + " characters. " + hint(NAME, 413));
    int max = limit(NAME, "maxImages");
    if (request.n() != null
        && (request.n() < 1 || request.n() > max || request.n() != request.n().intValue()))
      throw invalid("\"n\" must be an integer from 1 to " + max + ".");
    validate("model", "models", request.model());
    validate("size", "sizes", request.size());
    validate("quality", "qualities", request.quality());
    var result =
        broker.post(
            NAME,
            "image-generation/generate",
            new Request(
                prompt,
                request.n(),
                request.model(),
                request.size(),
                request.quality(),
                null,
                null),
            120000);
    if (!result.path("images").isArray())
      throw new Failure("molecule.dev returned a malformed image-generation response.", 502, null);
    return Broker.decode(result, Response.class);
  }
}
