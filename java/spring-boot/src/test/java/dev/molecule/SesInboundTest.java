package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.molecule.EmailsInbound.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class SesInboundTest {
  @Test
  void signedSns() throws Exception {
    var json = new ObjectMapper().findAndRegisterModules();
    var p =
        new ProcessBuilder("node", "../reference/ses-inbound.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var suite = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var registry = new BondRegistry();
    var http = new Http(registry);
    var calls = new ArrayList<String>();
    http.setClient(
        (url, args) -> {
          assertEquals("manual", args.get("redirect"));
          assertEquals(5000, args.get("timeout"));
          calls.add(url);
          return new Http.Response(
              200, "OK", Map.of(), suite.get("cert").asText(), new Http.Request(url));
        });
    var deliveries = json.createArrayNode();
    new Emails(registry)
        .setTransport(
            m -> {
              deliveries
                  .addObject()
                  .put("from", m.from().address())
                  .put("to", m.to().getFirst().address())
                  .put("subject", m.subject())
                  .put("text", m.text())
                  .set("headers", json.valueToTree(m.headers()));
              return new Emails.Result(List.of(), List.of(), "reply-id", null);
            });
    var cases = suite.get("cases");
    assertEquals(96, cases.size());
    var configs = new HashMap<List<String>, SesInbound>();
    int accepted = 0;
    for (var row : cases) {
      var payload = (ObjectNode) row.get("payload");
      var key = List.of(row.get("topic").asText(), row.get("account").asText());
      var provider =
          configs.computeIfAbsent(key, k -> new SesInbound(registry, k.get(0), k.get(1)));
      assertEquals(row.get("canonical").asText(), SesInbound.canonical(payload));
      for (var check : row.get("checks")) {
        var changed = payload.deepCopy().setAll((ObjectNode) check.get("patch"));
        boolean ok = provider.verifySignature(Map.of(), json.writeValueAsBytes(changed));
        assertEquals(check.get("ok").asBoolean(), ok);
        if (ok) accepted++;
      }
      var email = provider.parseWebhookPayload(Map.of(), json.writeValueAsString(payload));
      assertEquals(json.treeToValue(row.get("email"), InboundEmail.class), email);
      if (row.has("sent")) {
        assertTrue(provider.supportsReply());
        var reply =
            provider.replyTo(email, new InboundEmailReply(null, "answer", null, null, null, null));
        assertEquals("reply-id", reply.id());
        assertEquals(row.get("sent"), deliveries.remove(0));
      }
    }
    assertEquals(96, accepted);
    assertEquals(3, configs.size());
    assertEquals(3, calls.size());
    assertEquals(Set.of(suite.get("calls").get(0).asText()), Set.copyOf(calls));
    var unconfigured = new SesInbound(registry, null, null);
    assertThrows(
        IllegalStateException.class,
        () -> unconfigured.verifySignature(Map.of(), cases.get(0).get("payload")));
    assertFalse(unconfigured.verifySignature(Map.of(), "{"));
  }
}
