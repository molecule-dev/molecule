package dev.molecule;

import static dev.molecule.Broker.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;

public final class BrokerEmbeddings implements Embeddings {
  private static final String NAME = "ai-embeddings";
  private final Broker broker;
  private final String model;
  private final Integer dimensions;

  public BrokerEmbeddings(Broker broker, String model, Integer dimensions) {
    this.broker = broker;
    this.model = Objects.requireNonNullElse(model, "text-embedding-3-small");
    this.dimensions = dimensions;
  }

  public String name() {
    return "molecule";
  }

  public static List<List<String>> batchInputs(List<String> inputs) {
    int chars = 0,
        max = limit(NAME, "maxCharsPerInput"),
        total = limit(NAME, "maxTotalChars"),
        count = limit(NAME, "maxInputs");
    var batches = new ArrayList<List<String>>();
    var current = new ArrayList<String>();
    for (String s : inputs) {
      if (s.length() > max)
        throw large(
            "One input is "
                + s.length()
                + " characters; the hosted service accepts at most "
                + max
                + " per input. Split long documents into chunks before embedding.");
      if (!current.isEmpty() && (current.size() >= count || chars + s.length() > total)) {
        batches.add(List.copyOf(current));
        current.clear();
        chars = 0;
      }
      current.add(s);
      chars += s.length();
    }
    if (!current.isEmpty()) batches.add(List.copyOf(current));
    return List.copyOf(batches);
  }

  private static int tokens(JsonNode n) {
    return n.isNumber() && n.canConvertToInt() && n.asDouble() == n.intValue() && n.intValue() >= 0
        ? n.intValue()
        : 0;
  }

  private static Failure invalidVectors() {
    return new Failure(
        "The hosted embeddings response contained invalid vectors.",
        502,
        "hostedServices.error.invalidResponse");
  }

  public Result embed(Params params) {
    if (!broker.hasKey())
      throw new Failure(
          "Set MOLECULE_API_KEY to use hosted embeddings.",
          401,
          "hostedServices.error.tokenInvalid");
    String requested = Objects.requireNonNullElse(params.model(), model), actual = requested;
    Integer width = params.dimensions() == null ? dimensions : params.dimensions();
    var vectors = new ArrayList<List<Double>>();
    int prompt = 0, total = 0;
    for (var batch : batchInputs(params.input())) {
      var body = new LinkedHashMap<String, Object>();
      body.put("input", batch);
      body.put("model", requested);
      if (width != null && width != 0) body.put("dimensions", width);
      JsonNode result = broker.post(NAME, "embeddings/embed", body, 60000);
      if (!result.isObject())
        throw new Failure(
            "The hosted embeddings response must be an object.",
            502,
            "hostedServices.error.upstreamFailed");
      var part = result.path("embeddings");
      if (!part.isArray() || part.size() != batch.size()) throw invalidVectors();
      for (var vector : part) {
        if (!vector.isArray() || vector.isEmpty()) throw invalidVectors();
        var values = new ArrayList<Double>();
        for (var v : vector) {
          if (!v.isNumber() || !Double.isFinite(v.doubleValue())) throw invalidVectors();
          values.add(v.doubleValue());
        }
        vectors.add(List.copyOf(values));
      }
      actual = result.path("model").isTextual() ? result.path("model").asText() : requested;
      prompt += tokens(result.at("/usage/promptTokens"));
      total += tokens(result.at("/usage/totalTokens"));
    }
    return new Result(List.copyOf(vectors), actual, new Usage(prompt, total));
  }
}
