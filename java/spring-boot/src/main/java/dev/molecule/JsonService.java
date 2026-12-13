package dev.molecule;

import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.net.*;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Map;

/** JSON transport for service bonds. Credentials are scoped to one configured origin. */
final class JsonService {
  private final URI base;
  private final Map<String, String> headers;
  private final ObjectMapper json = new ObjectMapper();
  private final HttpClient client =
      HttpClient.newBuilder()
          .connectTimeout(Duration.ofSeconds(5))
          .followRedirects(HttpClient.Redirect.NEVER)
          .build();

  JsonService(URI base, Map<String, String> headers) {
    if (base.getHost() == null
        || base.getUserInfo() != null
        || base.getQuery() != null
        || base.getFragment() != null) throw new IllegalArgumentException("Invalid service URL");
    this.base = base;
    this.headers = Map.copyOf(headers);
  }

  static String segment(String value) {
    if (value.equals(".") || value.equals("..") || value.isEmpty())
      throw new IllegalArgumentException("Invalid path component");
    return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
  }

  JsonNode request(String method, String path, Object body) throws IOException {
    byte[] data =
        send(method, path, body == null ? null : json.writeValueAsBytes(body), "application/json");
    return data.length == 0 ? json.nullNode() : json.readTree(data);
  }

  static final class Status extends IOException {
    @java.io.Serial private static final long serialVersionUID = 1L;
    final int code;
    final String reason;

    Status(int code, String reason) {
      super("Service request failed with HTTP " + code);
      this.code = code;
      this.reason = reason;
    }
  }

  java.util.List<JsonNode> importRows(
      String path, java.util.List<? extends Map<String, Object>> rows) throws IOException {
    var payload = new StringBuilder();
    for (var row : rows) payload.append(json.writeValueAsString(row)).append('\n');
    var response =
        new String(
            send("POST", path, payload.toString().getBytes(StandardCharsets.UTF_8), "text/plain"),
            StandardCharsets.UTF_8);
    var results = new java.util.ArrayList<JsonNode>();
    for (String line : response.lines().toList()) results.add(json.readTree(line));
    return results;
  }

  private byte[] send(String method, String path, byte[] body, String contentType)
      throws IOException {
    var request =
        HttpRequest.newBuilder(URI.create(base.toString().replaceFirst("/+$", "") + "/" + path))
            .timeout(Duration.ofSeconds(15));
    headers.forEach(request::header);
    request.header("Content-Type", contentType);
    request.method(
        method,
        body == null
            ? HttpRequest.BodyPublishers.noBody()
            : HttpRequest.BodyPublishers.ofByteArray(body));
    try {
      var result = client.send(request.build(), HttpResponse.BodyHandlers.ofByteArray());
      if (result.statusCode() < 200 || result.statusCode() >= 300) {
        String reason = "";
        try {
          var error = json.readTree(result.body());
          if (error != null) reason = error.path("code").asText();
        } catch (com.fasterxml.jackson.core.JsonProcessingException malformed) {
          reason = "";
        }
        throw new Status(result.statusCode(), reason);
      }
      return result.body();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IOException(e);
    }
  }
}
