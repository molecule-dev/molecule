package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.*;
import java.net.http.*;
import java.time.*;
import java.time.format.DateTimeFormatterBuilder;
import java.util.*;
import java.util.function.Consumer;

public final class HttpAnalytics implements Analytics.Sink {
  private static final ObjectMapper JSON =
      new ObjectMapper()
          .setDefaultPropertyInclusion(
              JsonInclude.Value.construct(
                  JsonInclude.Include.NON_NULL, JsonInclude.Include.ALWAYS));
  private final Clock clock;
  private final String url, source;
  private final Duration timeout;
  private final Consumer<Exception> onError;
  private final HttpClient client = HttpClient.newHttpClient();

  public HttpAnalytics(
      String url, String source, Duration timeout, Consumer<Exception> onError, Clock clock) {
    this.url = url;
    this.source = Objects.requireNonNullElse(source, "unknown");
    this.timeout = Objects.requireNonNullElse(timeout, Duration.ofSeconds(5));
    this.onError = onError;
    this.clock = clock;
  }

  static String iso(Instant time) {
    return new DateTimeFormatterBuilder().appendInstant(3).toFormatter().format(time);
  }

  private void emit(String kind, Object event) {
    if (url == null || url.isEmpty()) return;
    try {
      var payload =
          Map.of("source", source, "kind", kind, "sentAt", iso(clock.instant()), "event", event);
      var request =
          HttpRequest.newBuilder(URI.create(url))
              .timeout(timeout)
              .header("content-type", "application/json")
              .POST(HttpRequest.BodyPublishers.ofByteArray(JSON.writeValueAsBytes(payload)))
              .build();
      int status = client.send(request, HttpResponse.BodyHandlers.discarding()).statusCode();
      if (status < 200 || status >= 300)
        throw new java.io.IOException("analytics endpoint responded " + status);
    } catch (Exception ex) {
      if (ex instanceof InterruptedException) Thread.currentThread().interrupt();
      if (onError != null) onError.accept(ex);
    }
  }

  @Override
  public void identify(Analytics.User user) {
    emit("identify", user);
  }

  @Override
  public void track(Analytics.Event event) {
    var fields = new LinkedHashMap<String, Object>();
    fields.put("name", event.name());
    fields.put("properties", event.properties());
    fields.put("userId", event.userId());
    fields.put("anonymousId", event.anonymousId());
    if (event.timestamp() != null) fields.put("timestamp", iso(event.timestamp()));
    fields.values().removeIf(Objects::isNull);
    emit("track", fields);
  }

  @Override
  public void page(Analytics.Page page) {
    emit("page", page);
  }

  @Override
  public void group(String id, Map<String, Object> traits) {
    emit("group", traits == null ? Map.of("groupId", id) : Map.of("groupId", id, "traits", traits));
  }
}
