package dev.molecule;

import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.net.*;
import java.net.http.*;
import java.time.Duration;
import java.util.*;
import org.springframework.core.env.Environment;

public final class RemoteBonds {
  private RemoteBonds() {}

  @FunctionalInterface
  public interface Secrets {
    Optional<String> get(String key) throws IOException;
  }

  @FunctionalInterface
  public interface Analytics {
    void track(String name, String userId, Map<String, Object> properties) throws IOException;
  }

  public record Email(String from, String to, String subject, String text) {}

  @FunctionalInterface
  public interface Emails extends dev.molecule.Emails.Transport {
    String sendMail(Email email) throws IOException;

    @Override
    default dev.molecule.Emails.Result sendMail(dev.molecule.Emails.Message message)
        throws IOException {
      if (message.to().size() != 1
          || !message.cc().isEmpty()
          || !message.bcc().isEmpty()
          || message.replyTo() != null
          || message.html() != null
          || !message.attachments().isEmpty()
          || message.text() == null)
        throw new IOException("This transport requires a single plain-text recipient");
      var to = message.to().getFirst().address();
      var id = sendMail(new Email(message.from().address(), to, message.subject(), message.text()));
      return new dev.molecule.Emails.Result(List.of(to), List.of(), id, null);
    }
  }

  @FunctionalInterface
  public interface Transport {
    JsonNode request(URI url, String token, Object payload) throws IOException;
  }

  public static Transport http() {
    var client =
        HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(10))
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();
    var json = new ObjectMapper();
    return (url, token, payload) -> {
      if (!url.getScheme().equals("https")) throw new IllegalArgumentException("HTTPS required");
      var request =
          HttpRequest.newBuilder(url)
              .timeout(Duration.ofSeconds(15))
              .header("Content-Type", "application/json");
      if (token != null) {
        if (token.isBlank() || !token.matches("[!-~]+"))
          throw new IOException("Missing or invalid provider credentials");
        request.header("Authorization", "Bearer " + token);
      }
      if (payload != null)
        request.POST(HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(payload)));
      try {
        var result = client.send(request.build(), HttpResponse.BodyHandlers.ofByteArray());
        if (result.statusCode() < 200 || result.statusCode() >= 300)
          throw new IOException("Provider returned HTTP " + result.statusCode());
        if (result.body().length == 0)
          return json.getNodeFactory()
              .textNode(result.headers().firstValue("x-message-id").orElse(""));
        return json.readTree(result.body());
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        throw new IOException("Request interrupted");
      }
    };
  }

  public static Secrets secrets(String provider, Environment env, Transport transport) {
    return switch (provider) {
      case "env" -> key -> Optional.ofNullable(env.getProperty(key));
      case "doppler" ->
          key -> {
            var uri =
                URI.create(
                    "https://api.doppler.com/v3/configs/config/secrets/download?format=json");
            var result = transport.request(uri, env.getRequiredProperty("DOPPLER_TOKEN"), null);
            return Optional.ofNullable(result.path(key).textValue());
          };
      default -> throw new IllegalArgumentException("Unknown secrets bond");
    };
  }

  public static Analytics analytics(String provider, Environment env, Transport transport) {
    return switch (provider) {
      case "posthog" ->
          (name, user, props) ->
              transport.request(
                  URI.create("https://us.i.posthog.com/capture/"),
                  null,
                  Map.of(
                      "api_key",
                      env.getRequiredProperty("POSTHOG_API_KEY"),
                      "event",
                      name,
                      "distinct_id",
                      user,
                      "properties",
                      props));
      case "mixpanel" ->
          (name, user, props) -> {
            var data = new LinkedHashMap<>(props);
            data.put("distinct_id", user);
            data.put("token", env.getRequiredProperty("MIXPANEL_TOKEN"));
            var result =
                transport.request(
                    URI.create("https://api.mixpanel.com/track"),
                    null,
                    List.of(Map.of("event", name, "properties", data)));
            if (result.asInt() != 1) throw new IOException("Mixpanel rejected event");
          };
      default -> throw new IllegalArgumentException("Unknown analytics bond");
    };
  }

  public static Emails emails(String provider, Environment env, Transport transport) {
    return switch (provider) {
      case "resend" ->
          message ->
              transport
                  .request(
                      URI.create("https://api.resend.com/emails"),
                      env.getRequiredProperty("RESEND_API_KEY"),
                      message)
                  .required("id")
                  .asText();
      case "sendgrid" ->
          message ->
              transport
                  .request(
                      URI.create("https://api.sendgrid.com/v3/mail/send"),
                      env.getRequiredProperty("SENDGRID_API_KEY"),
                      Map.of(
                          "from",
                          Map.of("email", message.from()),
                          "personalizations",
                          List.of(Map.of("to", List.of(Map.of("email", message.to())))),
                          "subject",
                          message.subject(),
                          "content",
                          List.of(Map.of("type", "text/plain", "value", message.text()))))
                  .asText();
      default -> throw new IllegalArgumentException("Unknown emails bond");
    };
  }
}
