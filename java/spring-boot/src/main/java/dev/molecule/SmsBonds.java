package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Sms.*;
import java.io.IOException;
import java.net.*;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import org.springframework.core.env.Environment;

public final class SmsBonds implements Sms.Provider {
  @FunctionalInterface
  public interface Transport {
    JsonNode request(URI url, String authorization, Map<String, String> form) throws IOException;
  }

  private final boolean twilio;
  private final Transport transport;
  private final String key, secret, from;

  public SmsBonds(String name, Environment env, Transport transport) {
    this.transport = transport;
    twilio =
        switch (name) {
          case "twilio" -> true;
          case "vonage" -> false;
          default -> throw new IllegalArgumentException("Unknown SMS provider");
        };
    key = env.getProperty(twilio ? "TWILIO_ACCOUNT_SID" : "VONAGE_API_KEY", "");
    secret = env.getProperty(twilio ? "TWILIO_AUTH_TOKEN" : "VONAGE_API_SECRET", "");
    from = env.getProperty(twilio ? "TWILIO_FROM_NUMBER" : "VONAGE_FROM_NUMBER", "");
  }

  private static String encode(String text) {
    return URLEncoder.encode(text, StandardCharsets.UTF_8);
  }

  public static Transport http() {
    var client =
        HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(10))
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();
    var mapper = new ObjectMapper();
    return (url, auth, fields) -> {
      if (!"https".equals(url.getScheme())
          || !Set.of("api.twilio.com", "rest.nexmo.com").contains(url.getHost()))
        throw new IOException("Unexpected SMS destination");
      var request = HttpRequest.newBuilder(url).timeout(Duration.ofSeconds(15));
      if (auth != null) request.header("Authorization", auth);
      if (fields != null) {
        var body = new StringJoiner("&");
        fields.forEach((k, v) -> body.add(encode(k) + "=" + encode(v)));
        request
            .header("Content-Type", "application/x-www-form-urlencoded")
            .POST(HttpRequest.BodyPublishers.ofString(body.toString()));
      }
      try {
        var result = client.send(request.build(), HttpResponse.BodyHandlers.ofByteArray());
        if (result.statusCode() / 100 != 2)
          throw new IOException("SMS provider returned HTTP " + result.statusCode());
        return mapper.readTree(result.body());
      } catch (InterruptedException error) {
        Thread.currentThread().interrupt();
        throw new IOException("SMS request interrupted", error);
      }
    };
  }

  private void validate() {
    if (key.isEmpty())
      throw new IllegalStateException(
          twilio
              ? "Twilio accountSid is required. Set config.accountSid or TWILIO_ACCOUNT_SID."
              : "Vonage apiKey is required. Set config.apiKey or VONAGE_API_KEY.");
    if (secret.isEmpty())
      throw new IllegalStateException(
          twilio
              ? "Twilio authToken is required. Set config.authToken or TWILIO_AUTH_TOKEN."
              : "Vonage apiSecret is required. Set config.apiSecret or VONAGE_API_SECRET.");
  }

  private String authorization() {
    return "Basic "
        + Base64.getEncoder().encodeToString((key + ":" + secret).getBytes(StandardCharsets.UTF_8));
  }

  private URI messages(String suffix) {
    return URI.create(
        "https://api.twilio.com/2010-04-01/Accounts/"
            + encode(key)
            + "/Messages"
            + suffix
            + ".json");
  }

  private static State state(String raw) {
    return switch (raw) {
      case "sending", "sent" -> State.sent;
      case "delivered", "read" -> State.delivered;
      case "failed", "undelivered", "canceled" -> State.failed;
      default -> State.queued;
    };
  }

  public Result send(String to, String message, Options options) throws IOException {
    validate();
    var sender = options != null && options.from() != null ? options.from() : from;
    if (sender.isEmpty())
      throw new IllegalStateException(
          "SMS sender number is required. Set config.defaultFrom, "
              + (twilio ? "TWILIO" : "VONAGE")
              + "_FROM_NUMBER, or options.from.");
    var form = new LinkedHashMap<String, String>();
    if (twilio) {
      form.put("To", to);
      form.put("From", sender);
      form.put("Body", message);
      if (options != null && options.scheduledAt() != null) {
        form.put("SendAt", options.scheduledAt().toString());
        form.put("ScheduleType", "fixed");
      }
      if (options != null && options.callbackUrl() != null && !options.callbackUrl().isEmpty())
        form.put("StatusCallback", options.callbackUrl());
      var response = transport.request(messages(""), authorization(), form);
      return new Result(
          response.required("sid").asText(),
          state(response.path("status").asText()),
          response.required("to").asText());
    }
    if (options != null && options.scheduledAt() != null)
      throw new IllegalArgumentException(
          "Vonage SMS API does not support scheduled sending. Use a job scheduler to delay dispatch.");
    form.put("api_key", key);
    form.put("api_secret", secret);
    form.put("to", to);
    form.put("from", sender);
    form.put("text", message);
    if (options != null && options.callbackUrl() != null && !options.callbackUrl().isEmpty()) {
      form.put("callback", options.callbackUrl());
      form.put("status-report-req", "true");
    }
    var response =
        transport
            .request(URI.create("https://rest.nexmo.com/sms/json"), null, form)
            .required("messages")
            .required(0);
    if (response.hasNonNull("error-text"))
      throw new IOException(
          "Vonage rejected the SMS to " + to + ": " + response.get("error-text").asText());
    return new Result(
        response.path("messageId").asText(response.path("message-id").asText("")),
        response.path("status").asText().equals("0") ? State.queued : State.failed,
        response.path("to").asText(to));
  }

  public Bulk sendBulk(List<Message> messages) {
    var results = new ArrayList<Result>();
    int failed = 0;
    for (var message : messages) {
      try {
        var item = send(message.to(), message.message(), message.options());
        results.add(item);
        if (item.status() == State.failed) failed++;
      } catch (IOException | RuntimeException error) {
        failed++;
        results.add(new Result("", State.failed, message.to()));
      }
    }
    return new Bulk(results, messages.size(), messages.size() - failed, failed);
  }

  public Status getStatus(String id) throws IOException {
    if (!twilio)
      throw new UnsupportedOperationException(
          "Vonage SMS API does not support message status polling. Use the callbackUrl option to receive delivery receipts via webhook.");
    validate();
    var response = transport.request(messages("/" + encode(id)), authorization(), null);
    var status = state(response.path("status").asText());
    var time = response.path("date_updated").asText(null);
    var delivered =
        status == State.delivered && time != null
            ? ZonedDateTime.parse(time, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant()
            : null;
    return new Status(
        response.required("sid").asText(),
        status,
        delivered,
        response.path("error_message").asText(null));
  }
}
