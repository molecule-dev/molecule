package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import dev.molecule.EmailsInbound.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class AgentMailTest {
  @Test
  void publishedAgentMail() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/agentmail.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var cases = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(96, cases.size());
    var registry = new BondRegistry();
    var http = new Http(registry);
    var calls = json.createArrayNode();
    http.setClient(
        (url, args) -> {
          var request = calls.addObject().put("url", url);
          for (var prop : List.of("method", "headers", "body"))
            if (args.containsKey(prop)) request.set(prop, json.valueToTree(args.get(prop)));
          assertEquals(15000, args.get("timeout"));
          Object result =
              url.contains("/attachments/")
                  ? Map.of("download_url", "https://download.test/content")
                  : url.endsWith("/reply")
                      ? Map.of("message_id", "reply-id")
                      : Map.of(
                          "message_id",
                          "wrong",
                          "inbox_id",
                          "other",
                          "text",
                          "full message",
                          "html",
                          "<p>full</p>");
          return new Http.Response(200, "OK", Map.of(), result, new Http.Request(url));
        });
    var service = new EmailsInbound(registry);
    var clock = Clock.fixed(Instant.ofEpochSecond(1800000000L), ZoneOffset.UTC);
    var secret = "whsec_" + Base64.getEncoder().encodeToString("fixture".getBytes(UTF_8));
    service.setProvider(
        new AgentMailInbound(
            http,
            clock,
            "fixture",
            secret,
            "https://agent.example.test///",
            null,
            300,
            url -> {
              calls.addObject().put("url", url).put("method", "GET");
              return new byte[] {0, 5, (byte) 129, (byte) 255};
            }));
    assertTrue(service.supportsReply());
    int accepted = 0;
    for (var row : cases) {
      calls.removeAll();
      var raw = row.get("raw").asText();
      for (var check : row.get("checks")) {
        var headers =
            json.convertValue(check.get("headers"), new TypeReference<Map<String, Object>>() {});
        boolean expected = check.get("ok").asBoolean();
        if (expected) accepted++;
        assertEquals(expected, service.verifySignature(headers, raw.getBytes(UTF_8)));
        assertFalse(service.verifySignature(headers, raw + " "));
      }
      var email = service.parseWebhookPayload(Map.of(), raw);
      var e = row.get("email");
      assertEquals(e.get("id").asText(), email.id());
      assertEquals(e.get("from").asText(), email.from());
      assertEquals(e.get("to"), json.valueToTree(email.to()));
      assertEquals(
          e.path("cc").isMissingNode() ? null : e.get("cc"),
          email.cc() == null ? null : json.valueToTree(email.cc()));
      assertEquals(e.get("subject").asText(), email.subject());
      assertEquals(e.path("textBody").textValue(), email.textBody());
      assertEquals(e.path("htmlBody").textValue(), email.htmlBody());
      assertEquals(e.get("headers"), json.valueToTree(email.headers()));
      assertEquals(e.get("receivedAt").asText(), JsonOutput.iso(email.receivedAt()));
      assertEquals(e.get("messageId").asText(), email.messageId());
      assertEquals(e.get("inReplyTo").asText(), email.inReplyTo());
      assertEquals(e.get("references"), json.valueToTree(email.references()));
      assertEquals(
          e.has("attachments")
              ? Arrays.asList(
                  json.treeToValue(e.get("attachments"), InboundEmailAttachment[].class))
              : null,
          email.attachments());
      var result =
          service.replyTo(email, json.treeToValue(row.get("reply"), InboundEmailReply.class));
      assertEquals(row.get("response"), json.valueToTree(result));
      assertEquals(row.get("calls"), calls);
    }
    assertEquals(576, accepted);
    var scoped = new AgentMailInbound(http, clock, "fixture", secret, null, "other", 300);
    assertThrows(
        IllegalArgumentException.class,
        () -> scoped.parseWebhookPayload(Map.of(), cases.get(0).get("raw").asText()));
    assertFalse(service.verifySignature(Map.of(), "x"));
  }
}
