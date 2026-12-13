package dev.molecule;

import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.*;
import okhttp3.OkHttpClient;
import okhttp3.RequestBody;

public final class Http {
  public record Request(String url) {}

  public record Response(
      int status, String statusText, Map<String, String> headers, Object data, Request request) {}

  public static final class Failure extends IOException {
    @Serial private static final long serialVersionUID = 1L;
    public final transient Request request;
    public final transient Response response;
    public final boolean isTimeout;
    public final boolean isAborted;
    public final String code;

    Failure(String message, Request request, Response response, boolean timeout) {
      this(message, request, response, timeout, false, null);
    }

    private Failure(
        String message,
        Request request,
        Response response,
        boolean timeout,
        boolean aborted,
        String code) {
      super(message);
      this.request = request;
      this.response = response;
      this.isTimeout = timeout;
      this.isAborted = aborted;
      this.code = code;
    }
  }

  public interface Client {
    Response request(String url, Map<String, Object> options)
        throws IOException, InterruptedException;

    default Response get(String url, Map<String, Object> options)
        throws IOException, InterruptedException {
      var copy = new LinkedHashMap<String, Object>(options == null ? Map.of() : options);
      copy.put("method", "GET");
      return request(url, copy);
    }

    default Response post(String url, Object body, Map<String, Object> options)
        throws IOException, InterruptedException {
      var copy = new LinkedHashMap<String, Object>(options == null ? Map.of() : options);
      copy.put("method", "POST");
      if (body != null) copy.put("body", body);
      return request(url, copy);
    }

    default Response put(String url, Object body, Map<String, Object> options)
        throws IOException, InterruptedException {
      var copy = new LinkedHashMap<String, Object>(options == null ? Map.of() : options);
      copy.put("method", "PUT");
      if (body != null) copy.put("body", body);
      return request(url, copy);
    }

    default Response patch(String url, Object body, Map<String, Object> options)
        throws IOException, InterruptedException {
      var copy = new LinkedHashMap<String, Object>(options == null ? Map.of() : options);
      copy.put("method", "PATCH");
      if (body != null) copy.put("body", body);
      return request(url, copy);
    }

    default Response delete(String url, Map<String, Object> options)
        throws IOException, InterruptedException {
      var copy = new LinkedHashMap<String, Object>(options == null ? Map.of() : options);
      copy.put("method", "DELETE");
      return request(url, copy);
    }
  }

  @FunctionalInterface
  public interface RequestInterceptor {
    Map<String, Object> apply(String url, Map<String, Object> options) throws IOException;
  }

  @FunctionalInterface
  public interface ResponseInterceptor {
    Response apply(Response response) throws IOException;
  }

  @FunctionalInterface
  public interface ErrorInterceptor {
    Response apply(Failure error) throws IOException;
  }

  public static final class ConfigurableClient implements Client {
    private final Client delegate;
    private final Map<String, Object> defaults;
    private final List<RequestInterceptor> requestInterceptors = new ArrayList<>();
    private final List<ResponseInterceptor> responseInterceptors = new ArrayList<>();
    private final List<ErrorInterceptor> errorInterceptors = new ArrayList<>();

    public ConfigurableClient(Client delegate, Map<String, Object> defaults) {
      this.delegate = delegate == null ? DEFAULT : delegate;
      this.defaults = defaults == null ? Map.of() : Map.copyOf(defaults);
    }

    public Runnable addRequestInterceptor(RequestInterceptor interceptor) {
      requestInterceptors.add(interceptor);
      return () -> requestInterceptors.remove(interceptor);
    }

    public Runnable addResponseInterceptor(ResponseInterceptor interceptor) {
      responseInterceptors.add(interceptor);
      return () -> responseInterceptors.remove(interceptor);
    }

    public Runnable addErrorInterceptor(ErrorInterceptor interceptor) {
      errorInterceptors.add(interceptor);
      return () -> errorInterceptors.remove(interceptor);
    }

    @Override
    public Response request(String url, Map<String, Object> options)
        throws IOException, InterruptedException {
      var merged = new LinkedHashMap<String, Object>(defaults);
      if (options != null) merged.putAll(options);
      for (var interceptor : List.copyOf(requestInterceptors))
        merged = new LinkedHashMap<>(interceptor.apply(url, merged));
      try {
        var res = delegate.request(url, merged);
        for (var interceptor : List.copyOf(responseInterceptors)) res = interceptor.apply(res);
        return res;
      } catch (Failure failure) {
        for (var interceptor : List.copyOf(errorInterceptors)) {
          var recovered = interceptor.apply(failure);
          if (recovered != null) return recovered;
        }
        throw failure;
      }
    }
  }

  public static ConfigurableClient create(Map<String, Object> defaults) {
    return new ConfigurableClient(DEFAULT, defaults);
  }

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final OkHttpClient DEFAULT_TRANSPORT =
      new OkHttpClient.Builder().readTimeout(Duration.ZERO).retryOnConnectionFailure(false).build();
  private static final Client DEFAULT = Http::send;
  private final BondRegistry registry;

  public Http(BondRegistry registry) {
    this.registry = registry;
  }

  public void setClient(Client client) {
    registry.bond("http-client", client);
  }

  public Client getClient() {
    return registry.get("http-client", Client.class).orElse(DEFAULT);
  }

  public boolean hasClient() {
    return registry.get("http-client", Client.class).isPresent();
  }

  public Response request(String url, Map<String, Object> options)
      throws IOException, InterruptedException {
    return getClient().request(url, options == null ? Map.of() : options);
  }

  private Response invoke(String method, String url, Object body, Map<String, Object> options)
      throws IOException, InterruptedException {
    var copy = new LinkedHashMap<String, Object>();
    if (options != null) copy.putAll(options);
    copy.put("method", method);
    if (body != null) copy.put("body", body);
    return request(url, copy);
  }

  public Response get(String url, Map<String, Object> options)
      throws IOException, InterruptedException {
    return invoke("GET", url, null, options);
  }

  public Response del(String url, Map<String, Object> options)
      throws IOException, InterruptedException {
    return invoke("DELETE", url, null, options);
  }

  public Response post(String url, Object body, Map<String, Object> options)
      throws IOException, InterruptedException {
    return invoke("POST", url, body, options);
  }

  public Response patch(String url, Object body, Map<String, Object> options)
      throws IOException, InterruptedException {
    return invoke("PATCH", url, body, options);
  }

  public Response put(String url, Object body, Map<String, Object> options)
      throws IOException, InterruptedException {
    return invoke("PUT", url, body, options);
  }

  private static String encode(String s) {
    return URLEncoder.encode(s, StandardCharsets.UTF_8)
        .replace("+", "%20")
        .replace("%21", "!")
        .replace("%27", "'")
        .replace("%28", "(")
        .replace("%29", ")")
        .replace("%7E", "~");
  }

  private static Response send(String url, Map<String, Object> options)
      throws IOException, InterruptedException {
    String method = options.getOrDefault("method", "GET").toString();
    String target = options.getOrDefault("baseURL", "") + url;
    if (options.get("params") instanceof Map<?, ?> params && !params.isEmpty()) {
      var query = new StringJoiner("&");
      params.forEach(
          (key, value) -> {
            if (value != null)
              query.add(encode(key.toString()) + "=" + encode(String.valueOf(value)));
          });
      if (query.length() > 0) target += (target.contains("?") ? "&" : "?") + query;
    }
    var request = new Request(target);
    var builder = new okhttp3.Request.Builder().url(target);
    var headers = new TreeMap<String, String>(String.CASE_INSENSITIVE_ORDER);
    if (options.get("headers") instanceof Map<?, ?> h)
      h.forEach((k, v) -> headers.put(k.toString(), v.toString()));
    Object body = options.get("body");
    RequestBody content =
        Set.of("POST", "PATCH", "PUT").contains(method)
            ? RequestBody.create(new byte[0], null)
            : null;
    if (body instanceof String text) {
      content = RequestBody.create(text, null);
      headers.putIfAbsent("Content-Type", "text/plain;charset=UTF-8");
    } else if (body != null && !(body instanceof Number || body instanceof Boolean)) {
      content = RequestBody.create(JSON.writeValueAsBytes(body), null);
      headers.putIfAbsent("Content-Type", "application/json");
    }
    headers.forEach(builder::header);
    long timeout = options.get("timeout") instanceof Number n ? n.longValue() : 0;
    String redirect = options.getOrDefault("redirect", "follow").toString();
    var transport =
        DEFAULT_TRANSPORT
            .newBuilder()
            .followRedirects(redirect.equals("follow"))
            .callTimeout(Duration.ofMillis(Math.max(0, timeout)))
            .build();
    try (var wire = transport.newCall(builder.method(method, content).build()).execute()) {
      int status = wire.code();
      int max =
          options.get(status >= 200 && status < 300 ? "maxResponseBytes" : "maxErrorBytes")
                  instanceof Number cap
              ? cap.intValue()
              : 0;
      String raw;
      if (max > 0 && max < Integer.MAX_VALUE) {
        var bytes = wire.body().byteStream().readNBytes(max + 1);
        raw = bytes.length > max ? "" : new String(bytes, java.nio.charset.StandardCharsets.UTF_8);
      } else raw = wire.body().string();
      if (redirect.equals("error") && Set.of(301, 302, 303, 307, 308).contains(status))
        throw new Failure("fetch failed", request, null, false);
      Object data = null;
      if ("text".equals(options.get("responseType"))) data = raw;
      else if (status != 204 && !raw.isEmpty()) {
        try {
          data =
              JSON.readerFor(Object.class)
                  .with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                  .readValue(raw);
        } catch (com.fasterxml.jackson.core.JsonProcessingException malformed) {
          data = null;
        }
      }
      var output = new LinkedHashMap<String, String>();
      wire.headers()
          .toMultimap()
          .forEach((k, v) -> output.put(k.toLowerCase(Locale.ROOT), String.join(", ", v)));
      String reason = wire.message();
      var response = new Response(status, reason, output, data, request);
      if (status < 200 || status >= 300)
        throw new Failure("HTTP " + status + ": " + reason, request, response, false);
      return response;
    } catch (InterruptedIOException error) {
      if (timeout <= 0) throw error;
      throw new Failure("Request timed out after " + timeout + "ms", request, null, true);
    }
  }
}
