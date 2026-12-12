package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Sms.*;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.Callable;
import org.junit.jupiter.api.Test;
import org.springframework.core.env.*;

class SmsTest {
  private static Object attempt(Callable<?> operation) throws Exception {
    try {
      return operation.call();
    } catch (IllegalStateException
        | UnsupportedOperationException
        | IllegalArgumentException error) {
      return error.getMessage();
    }
  }

  private static SmsBonds make(
      String name, String key, String secret, String from, SmsBonds.Transport client) {
    var env = new StandardEnvironment();
    env.getPropertySources().remove("systemEnvironment");
    env.getPropertySources()
        .addFirst(
            new MapPropertySource(
                "test",
                Map.of(
                    "TWILIO_ACCOUNT_SID",
                    key,
                    "TWILIO_AUTH_TOKEN",
                    secret,
                    "TWILIO_FROM_NUMBER",
                    from,
                    "VONAGE_API_KEY",
                    key,
                    "VONAGE_API_SECRET",
                    secret,
                    "VONAGE_FROM_NUMBER",
                    from)));
    return new SmsBonds(name, env, client);
  }

  @Test
  void publishedSms() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/sms.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    mapper.setSerializationInclusion(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL);
    var expected = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    for (String name : List.of("twilio", "vonage")) {
      var rows = new ArrayList<Object>();
      var sent = new ArrayList<Object>();
      boolean twilio = name.equals("twilio");
      SmsBonds.Transport client =
          (uri, auth, fields) -> {
            assertEquals("https", uri.getScheme());
            if (twilio) {
              assertEquals("api.twilio.com", uri.getHost());
              assertEquals(
                  "Basic "
                      + Base64.getEncoder()
                          .encodeToString(
                              "test:secret".getBytes(java.nio.charset.StandardCharsets.UTF_8)),
                  auth);
              if (fields == null) {
                String id =
                    uri.getPath()
                        .substring(uri.getPath().lastIndexOf('/') + 1)
                        .replace(".json", "");
                return mapper.valueToTree(Map.of("sid", id, "status", id));
              }
              assertEquals("/2010-04-01/Accounts/test/Messages.json", uri.getPath());
              sent.add(
                  Arrays.asList(
                      fields.get("To"),
                      fields.get("From"),
                      fields.get("Body"),
                      fields.get("StatusCallback"),
                      fields.get("ScheduleType"),
                      fields.get("SendAt") == null
                          ? null
                          : Instant.parse(fields.get("SendAt")).toEpochMilli(),
                      null));
              return mapper.valueToTree(
                  Map.of("sid", "generated", "status", fields.get("Body"), "to", fields.get("To")));
            }
            assertEquals("https://rest.nexmo.com/sms/json", uri.toString());
            assertNull(auth);
            assertEquals("test", fields.get("api_key"));
            assertEquals("secret", fields.get("api_secret"));
            sent.add(
                Arrays.asList(
                    fields.get("to"),
                    fields.get("from"),
                    fields.get("text"),
                    fields.get("callback"),
                    null,
                    null,
                    Boolean.valueOf(fields.get("status-report-req"))));
            return mapper.valueToTree(
                Map.of(
                    "messages",
                    List.of(
                        Map.of(
                            "message-id",
                            "generated",
                            "to",
                            fields.get("to"),
                            "status",
                            fields.get("text").equals("ok") ? "0" : "4"))));
          };
      for (var invalid :
          List.of(
              make(name, "", "", "", client),
              make(name, "test", "", "", client),
              make(name, "test", "secret", "", client)))
        rows.add(attempt(() -> invalid.send("destination", "text", null)));
      var provider = make(name, "test", "secret", "origin", client);
      String callback = "https://example.invalid/status";
      var options = new Options("override", Instant.parse("2030-01-02T03:04:05.000Z"), callback);
      rows.add(attempt(() -> provider.send("destination", "scheduled", options)));
      var messages =
          twilio
              ? List.of(
                  "queued",
                  "accepted",
                  "scheduled",
                  "sending",
                  "sent",
                  "delivered",
                  "read",
                  "failed",
                  "undelivered",
                  "canceled",
                  "unknown")
              : List.of("ok", "rejected");
      rows.add(
          provider.sendBulk(
              messages.stream()
                  .map(text -> new Message("destination", text, new Options(null, null, callback)))
                  .toList()));
      for (var message : messages) rows.add(attempt(() -> provider.getStatus(message)));
      rows.add(sent);
      assertEquals(expected.required(name), mapper.valueToTree(rows));
    }
  }
}
