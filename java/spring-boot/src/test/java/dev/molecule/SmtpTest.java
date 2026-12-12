package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.net.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

class SmtpTest {
  private final ObjectMapper json = new ObjectMapper();

  private JsonNode published(String subject) throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/smtp.mjs", subject)
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    return data;
  }

  @Test
  void publishedOptions() throws Exception {
    var data = published("");
    var smtp = new Smtp();
    assertEquals(96, data.get("options").size());
    for (var entry : data.get("options")) {
      var config = json.treeToValue(entry.get(0), Smtp.Config.class);
      assertEquals(entry.get(1), json.valueToTree(Smtp.buildTransportOptions(config)));
    }
    assertEquals(5, data.get("failures").size());
    for (var entry : data.get("failures")) {
      var config = json.treeToValue(entry.get(0), Smtp.Config.class);
      var error = assertThrows(Smtp.Error.class, () -> smtp.connectSmtp(config));
      assertEquals(entry.get(1).asText(), error.code);
      assertEquals(entry.get(2).asText(), error.getMessage());
    }
    var masks = data.get("masks");
    assertEquals(3, masks.size());
    var secret = "fixture-value";
    var config =
        new Smtp.Config(
            "localhost", 1025, false, new Smtp.Auth("test", secret, null), false, null, null, null);
    assertFalse(config.toString().contains(secret));
    var client = smtp.connectSmtp(config);
    var input = new StringJoiner(" ");
    input.add("test").add(secret);
    for (String s :
        List.of(secret, "\0test\0" + secret, "user=test\1auth=Bearer " + secret + "\1\1"))
      input.add(Base64.getEncoder().encodeToString(s.getBytes(UTF_8)));
    assertEquals(masks.get(0).asText(), client.sanitize(input.toString()));
    client.disconnect();
    client.disconnect();
    var error = assertThrows(Smtp.Error.class, client::verify);
    assertEquals(masks.get(1).asText(), error.code);
    assertEquals(masks.get(2).asText(), error.getMessage());
    assertEquals("disconnected", assertThrows(Smtp.Error.class, () -> client.sendMail(null)).code);
  }

  private static JsonNode read(JsonService inbox, String subject) throws Exception {
    var item =
        inbox
            .request("GET", "api/v1/messages", null)
            .required("messages")
            .valueStream()
            .filter(n -> subject.equals(n.path("Subject").asText()))
            .findFirst()
            .orElseThrow();
    return inbox.request(
        "GET", "api/v1/message/" + JsonService.segment(item.get("ID").asText()), null);
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_SERVICES", matches = "true")
  void liveMailpit() throws Exception {
    var subject = "smtp-" + UUID.randomUUID();
    var data = published(subject + "-node").required("sent");
    var config =
        new Smtp.Config(
            "127.0.0.1",
            Integer.parseInt(System.getenv().getOrDefault("MAILPIT_SMTP_PORT", "1025")),
            false,
            null,
            false,
            null,
            null,
            null);
    try (var client = new Smtp().connectSmtp(config)) {
      client.verify();
      var sent =
          client.sendMail(
              new Smtp.Message(
                  "sender@example.test",
                  List.of("a@example.test", "b@example.test"),
                  List.of("cc@example.test"),
                  List.of("bcc@example.test"),
                  subject,
                  "Hello 🌍",
                  "<strong>Hello 🌍</strong>",
                  "reply@example.test",
                  List.of(
                      new Smtp.Attachment("note.txt", "abc".getBytes(UTF_8), null, "text/plain")),
                  Map.of("X-Contract", List.of("mail"))));
      assertEquals(data.get("accepted"), json.valueToTree(sent.accepted()));
      assertEquals(4, sent.accepted().size());
      assertEquals(data.get("rejected"), json.valueToTree(sent.rejected()));
      assertFalse(sent.messageId().isBlank());
      assertTrue(sent.response().startsWith("250"));
      assertTrue(data.get("response").asText().startsWith("250"));
      var inbox =
          new JsonService(
              URI.create(
                  "http://127.0.0.1:" + System.getenv().getOrDefault("MAILPIT_HTTP_PORT", "8025")),
              Map.of());
      var expected = read(inbox, subject + "-node");
      var actual = read(inbox, subject);
      for (String name : List.of("From", "To", "Cc", "Bcc", "ReplyTo"))
        assertEquals(expected.required(name), actual.required(name), name);
      for (String name : List.of("Text", "HTML"))
        assertEquals(
            expected.required(name).asText().strip(), actual.required(name).asText().strip(), name);
      assertEquals("Hello 🌍", actual.get("Text").asText().strip());
      assertEquals(1, actual.required("Attachments").size());
      for (String key : List.of("FileName", "ContentType", "Size"))
        assertEquals(
            expected.at("/Attachments/0").required(key), actual.at("/Attachments/0").required(key));
    }
  }
}
