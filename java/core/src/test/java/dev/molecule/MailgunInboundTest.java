package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import dev.molecule.EmailsInbound.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class MailgunInboundTest {
  @Test
  void publishedMessages() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/mailgun-inbound.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    var suite = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock = Clock.fixed(Instant.ofEpochSecond(suite.get("now").asLong()), ZoneOffset.UTC);
    var registry = new BondRegistry();
    var service = new EmailsInbound(registry);
    service.setProvider(new MailgunInbound(registry, clock, "fixture", 300));
    assertEquals(suite.get("supported").asBoolean(), service.supportsReply());
    var outgoing = json.createArrayNode();
    new Emails(registry)
        .setTransport(
            m -> {
              var sent =
                  outgoing
                      .addObject()
                      .put("from", m.from().address())
                      .put("to", m.to().getFirst().address())
                      .put("subject", m.subject())
                      .put("text", m.text());
              if (m.html() != null) sent.put("html", m.html());
              if (!m.headers().isEmpty()) sent.set("headers", json.valueToTree(m.headers()));
              for (var f : m.attachments())
                sent.withArray("attachments")
                    .addObject()
                    .put("filename", f.filename())
                    .put("content", Base64.getEncoder().encodeToString(f.content().readAllBytes()))
                    .put("contentType", f.contentType())
                    .put("cid", f.cid());
              return new Emails.Result(List.of(), List.of(), "delivery", null);
            });
    assertEquals(144, suite.required("rows").size());
    int accepted = 0;
    for (var item : suite.get("rows")) {
      var email =
          service.parseWebhookPayload(
              Map.of(), json.convertValue(item.required("fields"), Object.class));
      var e = item.required("email");
      assertEquals(e.required("id").asText(), email.id());
      assertEquals(e.get("from").asText(), email.from());
      assertEquals(e.get("subject").asText(), email.subject());
      assertEquals(e.get("textBody").asText(), email.textBody());
      assertEquals(e.get("htmlBody").asText(), email.htmlBody());
      assertEquals(e.get("headers"), json.valueToTree(email.headers()));
      assertEquals(e.get("cc"), json.valueToTree(email.cc()));
      assertEquals(e.get("to"), json.valueToTree(email.to()));
      assertEquals(e.get("receivedAt").asText(), JsonOutput.iso(email.receivedAt()));
      assertEquals(e.path("messageId").textValue(), email.messageId());
      assertEquals(e.path("inReplyTo").textValue(), email.inReplyTo());
      assertEquals(
          e.has("references") ? e.get("references") : json.nullNode(),
          json.valueToTree(email.references()));
      assertEquals(
          Arrays.asList(json.treeToValue(e.get("attachments"), InboundEmailAttachment[].class)),
          email.attachments());
      for (var check : item.required("signatures")) {
        var valid =
            service.verifySignature(
                Map.of(),
                check.get("payload").asText().getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertEquals(check.get("valid").asBoolean(), valid);
        if (valid) accepted++;
      }
      var result =
          service.replyTo(email, json.treeToValue(item.get("reply"), InboundEmailReply.class));
      assertEquals(item.get("result"), json.valueToTree(result));
      assertEquals(item.get("sent"), outgoing.get(outgoing.size() - 1));
    }
    assertEquals(144, outgoing.size());
    assertEquals(96, accepted);
  }
}
