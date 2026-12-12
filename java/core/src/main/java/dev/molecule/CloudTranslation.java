package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.MarkupTokens.*;
import java.io.*;
import java.net.*;
import java.util.*;
import java.util.concurrent.atomic.*;
import java.util.regex.*;

public final class CloudTranslation implements Translation {
  @FunctionalInterface
  public interface Delay {
    void waitFor(long milliseconds) throws InterruptedException;
  }

  public record Config(
      Style style,
      String apiKey,
      String baseUrl,
      String defaultFormality,
      String defaultModelType) {
    @Override
    public String toString() {
      return style + " translation settings [REDACTED]";
    }
  }

  public static final class Error extends IOException {
    @Serial private static final long serialVersionUID = 1L;
    public final int status;

    Error(int status, String message) {
      super(message);
      this.status = status;
    }
  }

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final Set<Integer> RETRY = Set.of(429, 500, 502, 503, 504);
  private static final Pattern RATE_LIMIT =
      Pattern.compile("rate ?limit", Pattern.CASE_INSENSITIVE);
  private final Http http;
  private final Config config;
  private final boolean google;
  private final String key, base;
  private final Delay delay;
  private final AtomicLong chars = new AtomicLong();

  public CloudTranslation(BondRegistry registry, Config config) {
    this(registry, config, Thread::sleep);
  }

  public CloudTranslation(BondRegistry registry, Config config, Delay delay) {
    http = new Http(registry);
    this.config = config;
    this.delay = delay;
    google = config.style() == Style.GOOGLE;
    key = Objects.toString(config.apiKey(), "");
    base =
        present(config.baseUrl())
            ? config.baseUrl()
            : google
                ? "https://translation.googleapis.com"
                : key.endsWith(":fx") ? "https://api-free.deepl.com" : "https://api.deepl.com";
  }

  @Override
  public String name() {
    return google ? "google" : "deepl";
  }

  private static boolean present(String text) {
    return text != null && !text.isEmpty();
  }

  private static void set(Map<String, Object> body, String key, String value) {
    if (present(value)) body.put(key, value);
  }

  private long backoff(int attempt, Http.Response response) {
    if (!google)
      for (var h : response.headers().entrySet())
        if (h.getKey().equalsIgnoreCase("retry-after") && present(h.getValue())) {
          var m = Pattern.compile("^\\s*([+-]?\\d+)").matcher(h.getValue());
          if (!m.find()) return 0;
          return Math.clamp((long) (Double.parseDouble(m.group(1)) * 1000), 0L, 60000L);
        }
    return Math.min(30000L, 1000L << attempt);
  }

  private JsonNode call(String endpoint, String path, Map<String, Object> body) throws IOException {
    var headers = new LinkedHashMap<String, String>();
    if (google) headers.put("X-goog-api-key", key);
    else headers.put("Authorization", "DeepL-Auth-Key " + key);
    var opts =
        new LinkedHashMap<String, Object>(
            Map.of(
                "method",
                body == null ? "GET" : "POST",
                "redirect",
                "manual",
                "timeout",
                120000,
                "headers",
                headers));
    if (body != null) {
      headers.put("Content-Type", "application/json");
      opts.put("body", JSON.writeValueAsString(body));
    }
    String url =
        google || endpoint.equals("languages")
            ? URI.create(base).resolve(path).toString()
            : base + path;
    try {
      for (int attempt = 0; ; attempt++) {
        Http.Response response;
        try {
          response = http.request(url, opts);
        } catch (Http.Failure failure) {
          if (failure.response == null) throw failure;
          response = failure.response;
        }
        int status = response.status();
        var raw =
            response.data() instanceof String s ? s : JSON.writeValueAsString(response.data());
        if (status / 100 == 2) return JSON.readTree(raw);
        boolean retry =
            RETRY.contains(status)
                || (google ? status == 403 && RATE_LIMIT.matcher(raw).find() : status == 529);
        if (retry && attempt < (google ? 5 : 3)) {
          delay.waitFor(backoff(attempt, response));
          continue;
        }
        var detail = "HTTP " + status;
        try {
          var n = JSON.readTree(raw);
          String message = n.at(google ? "/error/message" : "/message").textValue();
          if (present(message)) detail = message;
        } catch (IOException malformed) {
          if (!raw.isEmpty() && raw.length() < 200) detail = raw;
        }
        throw new Error(
            status,
            (google ? "Google Translate" : "DeepL")
                + " "
                + endpoint
                + " API error ("
                + status
                + "): "
                + detail);
      }
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new InterruptedIOException("Translation interrupted");
    }
  }

  @Override
  public Result translate(Params input) throws IOException {
    var output = new ArrayList<Text>();
    var batch = new ArrayList<String>();
    int size = 0;
    for (var text : input.text()) {
      if (!batch.isEmpty()
          && (batch.size() >= (google ? 128 : 50) || google && size + text.length() > 25000)) {
        translateBatch(batch, input, output);
        batch.clear();
        size = 0;
      }
      batch.add(text);
      size += text.length();
    }
    if (!batch.isEmpty()) translateBatch(batch, input, output);
    return new Result(output);
  }

  private void translateBatch(List<String> batch, Params p, List<Text> output) throws IOException {
    boolean markup = p.tagHandling() != null, mask = google || !p.protect().isEmpty();
    var protectedValues =
        mask
            ? batch.stream()
                .map(t -> MarkupTokens.mask(t, p.protect(), markup, config.style()))
                .toList()
            : List.<Masked>of();
    var texts = mask ? protectedValues.stream().map(Masked::masked).toList() : batch;
    var body = new LinkedHashMap<String, Object>();
    if (google) {
      body.put("q", texts);
      body.put("target", p.targetLang());
      body.put("format", "html");
      set(body, "source", p.sourceLang());
    } else {
      body.put("text", texts);
      body.put("target_lang", p.targetLang());
      set(body, "source_lang", p.sourceLang());
      var formality = p.formality() == null ? config.defaultFormality() : p.formality();
      var type = p.modelType() == null ? config.defaultModelType() : p.modelType();
      if (!"default".equals(formality)) set(body, "formality", formality);
      if (!"latency_optimized".equals(type)) set(body, "model_type", type);
      if (p.preserveFormatting() != null) body.put("preserve_formatting", p.preserveFormatting());
      set(body, "glossary_id", p.glossaryId());
      set(body, "tag_handling", p.tagHandling());
      if (mask) {
        body.put("tag_handling", Objects.requireNonNullElse(p.tagHandling(), "xml"));
        body.put("ignore_tags", List.of("x"));
      }
      set(body, "context", p.context());
    }
    var response = call("translate", google ? "/language/translate/v2" : "/v2/translate", body);
    if (google) chars.addAndGet(batch.stream().mapToLong(String::length).sum());
    var results = response.at(google ? "/data/translations" : "/translations");
    if (!results.isArray()) throw new IOException("Missing translations");
    int i = 0;
    for (var item : results) {
      String translated = item.required(google ? "translatedText" : "text").textValue();
      if (mask)
        translated =
            MarkupTokens.restore(
                translated, protectedValues.get(i).originals(), markup, config.style());
      String source =
          google
              ? item.path("detectedSourceLanguage").asText(Objects.toString(p.sourceLang(), ""))
              : item.path("detected_source_language").textValue();
      output.add(new Text(translated, source));
      i++;
    }
  }

  @Override
  public List<Language> getSupportedLanguages(String type) throws IOException {
    var data =
        call(
            "languages",
            google
                ? "/language/translate/v2/languages?target=en"
                : "/v2/languages" + (present(type) ? "?type=" + MarketHttp.encode(type) : ""),
            null);
    var out = new ArrayList<Language>();
    for (var n : google ? data.at("/data/languages") : data) {
      var code = n.required("language").textValue();
      out.add(
          new Language(
              code,
              n.path("name").asText(google ? code : null),
              !google && n.has("supports_formality")
                  ? n.path("supports_formality").booleanValue()
                  : null));
    }
    return out;
  }

  @Override
  public Usage getUsage() throws IOException {
    if (google) return new Usage(chars.get(), Double.POSITIVE_INFINITY);
    var result = call("usage", "/v2/usage", null);
    return new Usage(
        result.required("character_count").longValue(),
        result.required("character_limit").doubleValue());
  }
}
