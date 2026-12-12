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
    var request =
        HttpRequest.newBuilder(URI.create(base.toString().replaceFirst("/+$", "") + "/" + path))
            .timeout(Duration.ofSeconds(15));
    headers.forEach(request::header);
    request.header("Content-Type", "application/json");
    request.method(
        method,
        body == null
            ? HttpRequest.BodyPublishers.noBody()
            : HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(body)));
    try {
      var result = client.send(request.build(), HttpResponse.BodyHandlers.ofByteArray());
      if (result.statusCode() < 200 || result.statusCode() >= 300)
        throw new IOException("Service request failed with HTTP " + result.statusCode());
      return result.body().length == 0 ? json.nullNode() : json.readTree(result.body());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IOException(e);
    }
  }
}
