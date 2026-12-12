package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.molecule.Notifications.*;
import java.net.URI;
import java.net.http.*;
import java.time.*;
import java.util.*;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

public final class NotificationChannel implements Notifications.Provider {
  public enum Kind {
    slack,
    webhook
  }

  private static final HttpClient CLIENT = HttpClient.newHttpClient();
  private static final ObjectMapper JSON = new ObjectMapper();
  private final Kind kind;
  private final String url, secret;
  private final Duration timeout;
  private final Clock clock;

  public NotificationChannel(Kind kind, String url, String secret) {
    this(kind, url, secret, Duration.ofSeconds(10), Clock.systemUTC());
  }

  public NotificationChannel(Kind kind, String url, String secret, Duration timeout, Clock clock) {
    this.kind = kind;
    this.url = url;
    this.secret = secret;
    this.timeout = timeout;
    this.clock = clock;
  }

  public String name() {
    return kind.name();
  }

  public Result send(Notification notification) {
    boolean slack = kind == Kind.slack;
    if (url == null || url.isEmpty())
      return new Result(
          false, slack ? "Slack webhook URL not configured." : "Webhook URL not configured.");
    try {
      var payload = new LinkedHashMap<String, Object>();
      if (slack) payload.put("text", "*" + notification.subject() + "*\n" + notification.body());
      else {
        payload.put("subject", notification.subject());
        payload.put("body", notification.body());
        payload.put("timestamp", Notifications.timestamp(clock.instant()));
        if (notification.metadata() != null) payload.put("metadata", notification.metadata());
      }
      var body = JSON.writeValueAsBytes(payload);
      var request =
          HttpRequest.newBuilder(URI.create(url))
              .timeout(timeout)
              .header("Content-Type", "application/json")
              .POST(HttpRequest.BodyPublishers.ofByteArray(body));
      if (!slack && secret != null && !secret.isEmpty()) {
        var mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(secret.getBytes(UTF_8), "HmacSHA256"));
        request.header("X-Signature-256", "sha256=" + HexFormat.of().formatHex(mac.doFinal(body)));
      }
      int status =
          CLIENT.send(request.build(), HttpResponse.BodyHandlers.discarding()).statusCode();
      if (status < 200 || status >= 300)
        return new Result(false, (slack ? "Slack" : "Webhook") + " returned HTTP " + status);
      return new Result(true, null);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return new Result(false, "This operation was aborted");
    } catch (HttpTimeoutException e) {
      return new Result(false, "This operation was aborted");
    } catch (Exception e) {
      return new Result(false, Objects.requireNonNullElse(e.getMessage(), "fetch failed"));
    }
  }
}
