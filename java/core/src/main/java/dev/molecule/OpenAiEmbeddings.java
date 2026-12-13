package dev.molecule;

import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.net.*;
import java.net.http.*;
import java.nio.*;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.time.format.*;
import java.util.*;

public final class OpenAiEmbeddings implements Embeddings {
  public static final class RequestError extends IOException {
    @Serial private static final long serialVersionUID = 1L;
    private final int status;

    public int status() {
      return status;
    }

    RequestError(int status) {
      super(
          (status == 429 ? "Vendor rate limit" : "Vendor request failed")
              + " (HTTP "
              + status
              + ").");
      this.status = status;
    }
  }

  private static final ObjectMapper JSON =
      new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
  private static final int MAX_BYTES = 170000000;
  private static final String INVALID =
      "An HTTP(S) base URL without credentials or a query is required";
  private final HttpClient client =
      HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
  private final URI endpoint;
  private final String key, model;
  private final Integer dimensions;
  private final int batch;

  public OpenAiEmbeddings(
      String baseUrl, String apiKey, String defaultModel, Integer dimensions, int maxBatchSize) {
    var base =
        baseUrl == null || baseUrl.isEmpty()
            ? "https://api.openai.com"
            : baseUrl.replaceAll("/+$", "");
    URI url;
    try {
      url = URI.create(base);
    } catch (IllegalArgumentException invalid) {
      throw new IllegalArgumentException(INVALID);
    }
    if (url.getHost() == null
        || !url.getScheme().matches("(?i)https?")
        || url.getUserInfo() != null
        || url.getQuery() != null
        || url.getFragment() != null) throw new IllegalArgumentException(INVALID);
    if (maxBatchSize < 1)
      throw new IllegalArgumentException("OpenAI embedding batch size must be a positive integer");
    endpoint = URI.create(base + (base.endsWith("/v1") ? "" : "/v1") + "/embeddings");
    key = Objects.requireNonNullElse(apiKey, "");
    model = Objects.requireNonNullElse(defaultModel, "text-embedding-3-small");
    this.dimensions = dimensions;
    batch = maxBatchSize;
  }

  public String name() {
    return "openai";
  }

  public Result embed(Params params) throws IOException {
    var inputs = params.input();
    var requested = Objects.requireNonNullElse(params.model(), model);
    var dims = params.dimensions() == null ? dimensions : params.dimensions();
    if (inputs.isEmpty()) return new Result(List.of(), requested, new Usage(0, 0));
    if (key.isEmpty() && endpoint.getHost().equalsIgnoreCase("api.openai.com"))
      throw new IOException("Set OPENAI_API_KEY to use OpenAI embeddings.");
    var vectors = new ArrayList<List<Double>>();
    int prompt = 0, total = 0;
    var actual = requested;
    for (int start = 0; start < inputs.size(); start += batch) {
      var part = inputs.subList(start, (int) Math.min(inputs.size(), (long) start + batch));
      var body = JSON.createObjectNode().put("model", requested);
      body.set("input", JSON.valueToTree(part));
      body.put("encoding_format", "float");
      if (dims != null) body.put("dimensions", dims);
      var result = request(body);
      var rows = new ArrayList<List<Double>>(Collections.nCopies(part.size(), null));
      if (result.path("data").isArray())
        for (var row : result.get("data")) {
          var index = row.path("index");
          int n = index.intValue();
          if (!index.isNumber()
              || index.doubleValue() != n
              || n < 0
              || n >= part.size()
              || rows.get(n) != null)
            throw new IOException("OpenAI returned an invalid embedding index.");
          var vector = row.path("embedding");
          if (!vector.isArray()
              || vector.isEmpty()
              || !vector
                  .valueStream()
                  .allMatch(v -> v.isNumber() && Double.isFinite(v.doubleValue())))
            throw new IOException("Embedding response contained an invalid dense vector.");
          rows.set(n, vector.valueStream().map(JsonNode::asDouble).toList());
        }
      if (rows.contains(null))
        throw new IOException("Embedding response contained an invalid dense vector.");
      vectors.addAll(rows);
      prompt += tokens(result.at("/usage/prompt_tokens"));
      total += tokens(result.at("/usage/total_tokens"));
      actual = result.path("model").isTextual() ? result.path("model").textValue() : requested;
    }
    return new Result(List.copyOf(vectors), actual, new Usage(prompt, total));
  }

  private static int tokens(JsonNode value) {
    return value.isNumber() && value.doubleValue() == value.intValue() && value.intValue() >= 0
        ? value.intValue()
        : 0;
  }

  private static long delay(String value, int attempt) {
    if (!value.isBlank()) {
      try {
        double seconds = Double.parseDouble(value.strip());
        if (Double.isFinite(seconds) && seconds >= 0)
          return Math.min((long) Math.ceil(seconds), 60) * 1000;
      } catch (NumberFormatException e) {
        try {
          var date = ZonedDateTime.parse(value, DateTimeFormatter.RFC_1123_DATE_TIME);
          return Math.clamp(
                  Math.ceilDiv(Duration.between(Instant.now(), date.toInstant()).toMillis(), 1000),
                  0,
                  60)
              * 1000L;
        } catch (DateTimeException invalid) {
          return 1000L << attempt;
        }
      }
    }
    return 1000L << attempt;
  }

  private JsonNode request(JsonNode body) throws IOException {
    var builder =
        HttpRequest.newBuilder(endpoint)
            .timeout(Duration.ofSeconds(60))
            .header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofByteArray(JSON.writeValueAsBytes(body)));
    if (!key.isEmpty()) builder.header("Authorization", "Bearer " + key);
    try {
      for (int attempt = 0; ; attempt++) {
        HttpResponse<InputStream> response;
        try {
          response = client.send(builder.build(), HttpResponse.BodyHandlers.ofInputStream());
        } catch (IOException e) {
          throw new IOException("Vendor connection failed.");
        }
        int status = response.statusCode();
        try (var stream = response.body()) {
          if (status >= 200 && status < 300) return read(stream);
          if (attempt >= 3 || !Set.of(429, 503, 529).contains(status))
            throw new RequestError(status);
        }
        Thread.sleep(delay(response.headers().firstValue("retry-after").orElse(""), attempt));
      }
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IOException("Vendor connection failed.");
    }
  }

  private static JsonNode read(InputStream stream) throws IOException {
    var body = stream.readNBytes(MAX_BYTES + 1);
    if (body.length > MAX_BYTES)
      throw new IOException("Vendor JSON response exceeded the size limit.");
    JsonNode data;
    try {
      data =
          JSON.readTree(
              StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(body)).toString());
    } catch (IOException e) {
      throw new IOException("Vendor returned invalid JSON.");
    }
    if (data == null || data.isMissingNode())
      throw new IOException("Vendor returned invalid JSON.");
    if (!data.isObject()) throw new IOException("Embedding response was not a JSON object.");
    return data;
  }
}
