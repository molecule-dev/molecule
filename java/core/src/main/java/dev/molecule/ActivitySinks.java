package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.*;
import java.net.http.*;
import java.time.Duration;
import java.util.*;

public final class ActivitySinks {
  private ActivitySinks() {}

  public static Activity.Sink console(Logging.Logger logger) {
    return event -> {
      String message = "[activity] " + event.type() + " " + event.status();
      try {
        logger.info(
            message,
            Map.of(
                "id",
                event.id(),
                "type",
                event.type(),
                "status",
                event.status(),
                "timestamp",
                event.timestamp()));
      } catch (RuntimeException failure) {
        System.err.println("Activity logger failed.");
        System.out.println(message);
      }
    };
  }

  public static Activity.Sink http(Logging.Logger logger, String url, String token, String appId) {
    var client = HttpClient.newHttpClient();
    var mapper = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    return event -> {
      if (url == null || url.isEmpty()) {
        logger.debug(
            "[activity] no activity URL configured (MOLECULE_ACTIVITY_URL); skipping POST");
        return;
      }
      try {
        var uri = URI.create(url);
        var request =
            HttpRequest.newBuilder(uri)
                .timeout(Duration.ofSeconds(30))
                .header("Content-Type", "application/json");
        if (token != null && !token.isEmpty()) request.header("Authorization", "Bearer " + token);
        if (appId != null && !appId.isEmpty()) request.header("X-Molecule-App-Id", appId);
        int status =
            client
                .send(
                    request
                        .POST(
                            HttpRequest.BodyPublishers.ofByteArray(mapper.writeValueAsBytes(event)))
                        .build(),
                    HttpResponse.BodyHandlers.discarding())
                .statusCode();
        if (status < 200 || status >= 300)
          logger.warn(
              "[activity] POST " + uri.getScheme() + "://" + uri.getHost() + " failed: " + status);
      } catch (Exception e) {
        if (e instanceof InterruptedException) Thread.currentThread().interrupt();
        logger.warn("[activity] failed to POST activity event:", e.getClass().getSimpleName());
      }
    };
  }
}
