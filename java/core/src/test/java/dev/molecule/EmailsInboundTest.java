package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.EmailsInbound.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class EmailsInboundTest {
  @Test
  void publishedReplyCapabilities() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/inbound.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var ref = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var registry = new BondRegistry();
    var api = new EmailsInbound(registry);
    var out = new ArrayList<Object>();
    out.add(api.hasProvider());
    out.add(assertThrows(IllegalStateException.class, api::getProvider).getMessage());
    assertThrows(IllegalStateException.class, registry::validateBonds);
    Map<String, Object> headers = Map.of("source", "test");
    String body = "body";
    var email =
        new InboundEmail(
            "a", null, null, null, null, null, null, null, null, null, null, null, null);
    var reply = new InboundEmailReply("b", null, null, null, null, null);
    class Inbound implements EmailsInbound.Provider {
      public InboundEmail parseWebhookPayload(Map<String, Object> h, Object b) {
        out.add(h == headers);
        out.add(b == body);
        return email;
      }

      public Boolean verifySignature(Map<String, Object> h, Object b) {
        return h == headers && b == body;
      }
    }
    for (int mode : List.of(0, 1, 2)) {
      class Replies extends Inbound implements ReplyProvider {
        public Boolean supportsReply() {
          return mode == 2;
        }

        public InboundEmailReplyResult replyTo(InboundEmail e, InboundEmailReply r) {
          out.add(e == email);
          out.add(r == reply);
          return new InboundEmailReplyResult("ok");
        }
      }
      var provider = mode == 0 ? new Inbound() : new Replies();
      api.setProvider(provider);
      registry.validateBonds();
      out.add(api.getProvider() == provider);
      out.add(api.hasProvider());
      out.add(api.supportsReply());
      out.add(api.parseWebhookPayload(headers, body) == email);
      out.add(api.verifySignature(headers, body));
      try {
        out.add(api.replyTo(email, reply));
      } catch (UnsupportedOperationException e) {
        out.add(e.getMessage());
      }
    }
    assertEquals(ref, mapper.valueToTree(out));
  }
}
