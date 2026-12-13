package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Function;

/**
 * Full Doppler secrets provider with TTL cache, 401/403 fail-closed latch, set/delete/syncToEnv.
 */
public final class DopplerSecrets implements RemoteBonds.Secrets {
  public static final String DEFAULT_API_URL = "https://api.doppler.com/v3";
  private static final ObjectMapper JSON = new ObjectMapper();

  public static final class AccessDeniedException extends IOException {
    private static final long serialVersionUID = 1L;

    public AccessDeniedException(String message) {
      super(message);
    }
  }

  public record Options(
      String token,
      String project,
      String config,
      Long cacheTtlMs,
      Boolean fallbackToEnv,
      String baseUrl) {
    public static Options defaults() {
      return new Options(null, null, null, null, null, null);
    }
  }

  private final String token;
  private final String project;
  private final String config;
  private final long cacheTtlMs;
  private final boolean fallbackToEnv;
  private final String baseUrl;
  private final Function<String, String> env;
  private final Map<String, String> syncedEnv;
  private final HttpClient http;
  private final Clock clock;
  private final RemoteBonds.Transport legacyTransport;

  private volatile Map<String, String> secretsCache;
  private volatile long cacheTimeMs;
  private volatile int cacheGeneration;
  private volatile boolean accessDenied;
  private volatile AccessDeniedException lastDenial;

  public DopplerSecrets(Options options, Function<String, String> env) {
    this(options, env, new ConcurrentHashMap<>(), Clock.systemUTC(), null);
  }

  public DopplerSecrets(
      Options options,
      Function<String, String> env,
      Map<String, String> syncedEnv,
      Clock clock,
      RemoteBonds.Transport legacyTransport) {
    var opts = options == null ? Options.defaults() : options;
    this.env = env == null ? k -> null : env;
    this.syncedEnv = syncedEnv == null ? new ConcurrentHashMap<>() : syncedEnv;
    this.clock = clock == null ? Clock.systemUTC() : clock;
    this.legacyTransport = legacyTransport;
    this.token = opts.token() != null ? opts.token() : this.env.apply("DOPPLER_TOKEN");
    this.project = opts.project();
    this.config = opts.config();
    this.cacheTtlMs = opts.cacheTtlMs() != null ? opts.cacheTtlMs() : 60_000L;
    this.fallbackToEnv = resolveFallbackToEnv(opts.fallbackToEnv(), this.env);
    String url =
        opts.baseUrl() != null
            ? opts.baseUrl()
            : Objects.requireNonNullElse(this.env.apply("DOPPLER_API_URL"), DEFAULT_API_URL);
    this.baseUrl = url.endsWith("/") ? url.substring(0, url.length() - 1) : url;
    this.http =
        HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(10))
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();
  }

  public static boolean resolveFallbackToEnv(Boolean option, Function<String, String> env) {
    if (option != null) return option;
    String raw = env == null ? null : env.apply("DOPPLER_FALLBACK_TO_ENV");
    if (raw == null) return true;
    return !raw.matches("(?i)^(false|0|no|off)$");
  }

  @Override
  public String name() {
    return "doppler";
  }

  @Override
  public Optional<String> get(String key) throws IOException {
    try {
      var secrets = fetchSecrets("get");
      return Optional.ofNullable(secrets.get(key));
    } catch (AccessDeniedException denied) {
      throw denied;
    } catch (IOException ex) {
      if (!fallbackToEnv) throw ex;
      String envVal = syncedEnv.containsKey(key) ? syncedEnv.get(key) : env.apply(key);
      return Optional.ofNullable(envVal);
    }
  }

  @Override
  public Map<String, String> getMany(List<String> keys) throws IOException {
    try {
      var secrets = fetchSecrets("getMany");
      var out = new LinkedHashMap<String, String>();
      for (String k : keys) out.put(k, secrets.get(k));
      return out;
    } catch (AccessDeniedException denied) {
      throw denied;
    } catch (IOException ex) {
      if (!fallbackToEnv) throw ex;
      var out = new LinkedHashMap<String, String>();
      for (String k : keys) {
        out.put(k, syncedEnv.containsKey(k) ? syncedEnv.get(k) : env.apply(k));
      }
      return out;
    }
  }

  public void set(String key, String value) throws IOException {
    update("set", key, value);
  }

  public void delete(String key) throws IOException {
    update("delete", key, "");
  }

  @Override
  public boolean isAvailable() {
    try {
      fetchSecrets("isAvailable");
      return true;
    } catch (IOException ignored) {
      return false;
    }
  }

  public void syncToEnv(List<String> keys) {
    try {
      var secrets = fetchSecrets("syncToEnv");
      for (String k : keys) {
        if (secrets.containsKey(k)) syncedEnv.put(k, secrets.get(k));
      }
    } catch (IOException ignored) {
      // Best-effort sync mirrors published provider.ts
    }
  }

  public Map<String, String> syncedEnv() {
    return Collections.unmodifiableMap(syncedEnv);
  }

  private void update(String operation, String key, String value) throws IOException {
    var payload = new LinkedHashMap<String, Object>();
    if (project != null) payload.put("project", project);
    if (config != null) payload.put("config", config);
    payload.put("secrets", Map.of(key, value));
    URI uri = URI.create(baseUrl + "/configs/config/secrets");
    sendRequest(operation, uri, "POST", payload);
    secretsCache = null;
    cacheGeneration++;
  }

  private Map<String, String> fetchSecrets(String operation) throws IOException {
    long now = clock.millis();
    if (!"isAvailable".equals(operation)
        && secretsCache != null
        && now - cacheTimeMs < cacheTtlMs) {
      return secretsCache;
    }
    var qs = new StringBuilder("format=json");
    if (project != null && !project.isEmpty())
      qs.append("&project=").append(URLEncoder.encode(project, StandardCharsets.UTF_8));
    if (config != null && !config.isEmpty())
      qs.append("&config=").append(URLEncoder.encode(config, StandardCharsets.UTF_8));
    URI uri = URI.create(baseUrl + "/configs/config/secrets/download?" + qs);

    int gen = cacheGeneration;
    AccessDeniedException observed = lastDenial;
    JsonNode body = sendRequest(operation, uri, "GET", null);
    if (body == null || !body.isObject()) {
      throw (lastDenial != observed && lastDenial != null)
          ? lastDenial
          : new IOException("Doppler returned an invalid secret map.");
    }
    var map = new LinkedHashMap<String, String>();
    for (var entry : body.properties()) {
      if (!entry.getValue().isTextual()) {
        throw (lastDenial != observed && lastDenial != null)
            ? lastDenial
            : new IOException("Doppler returned an invalid secret map.");
      }
      map.put(entry.getKey(), entry.getValue().textValue());
    }
    if (lastDenial != observed && lastDenial != null) throw lastDenial;
    if (gen == cacheGeneration) {
      secretsCache = Map.copyOf(map);
      cacheTimeMs = clock.millis();
    }
    return map;
  }

  private JsonNode sendRequest(String operation, URI uri, String method, Object body)
      throws IOException {
    AccessDeniedException observed = lastDenial;
    if (token == null || token.isBlank()) {
      throw new IOException(
          "Doppler token not configured. Set DOPPLER_TOKEN or pass token option.");
    }
    if (legacyTransport != null) {
      JsonNode node = legacyTransport.request(uri, token, body);
      accessDenied = false;
      return node;
    }
    var builder =
        HttpRequest.newBuilder(uri)
            .timeout(Duration.ofSeconds(10))
            .header("Authorization", "Bearer " + token)
            .header("Content-Type", "application/json");
    if ("POST".equals(method)) {
      builder.POST(HttpRequest.BodyPublishers.ofByteArray(JSON.writeValueAsBytes(body)));
    } else {
      builder.GET();
    }
    HttpResponse<byte[]> resp;
    try {
      resp = http.send(builder.build(), HttpResponse.BodyHandlers.ofByteArray());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IOException("Doppler network request failed.");
    } catch (IOException e) {
      if ((accessDenied || lastDenial != observed) && lastDenial != null) throw lastDenial;
      throw new IOException("Doppler network request failed.");
    }
    int status = resp.statusCode();
    if (status < 200 || status >= 300) {
      String msg = "Doppler API error: " + status;
      if (status == 401 || status == 403) {
        lastDenial = new AccessDeniedException(msg);
        accessDenied = true;
        secretsCache = null;
        cacheGeneration++;
        throw lastDenial;
      }
      if ((accessDenied || lastDenial != observed) && lastDenial != null) throw lastDenial;
      throw new IOException(msg);
    }
    if (lastDenial != observed && lastDenial != null) throw lastDenial;
    accessDenied = false;
    if (resp.body().length == 0) return JSON.createObjectNode();
    try {
      return JSON.readTree(resp.body());
    } catch (IOException e) {
      throw new IOException("Doppler returned an invalid secret map.");
    }
  }
}
