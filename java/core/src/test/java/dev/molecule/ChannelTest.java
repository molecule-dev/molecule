package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.MessagingChannel.*;
import java.io.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class ChannelTest {
  private final ObjectMapper json = new ObjectMapper();

  @Test
  void publishedChannels() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/channels.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var suite = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock = Clock.fixed(Instant.parse(suite.required("now").textValue()), ZoneOffset.UTC);
    assertEquals(5, suite.required("cases").size());
    for (var item : suite.get("cases")) {
      var registry = new BondRegistry();
      MessagingChannel.Provider provider =
          switch (item.required("name").textValue()) {
            case "discord" ->
                new DiscordChannel(
                    registry, clock, "test", suite.required("publicKey").textValue());
            case "slack" -> new SlackChannel(registry, clock, "test", "test-value");
            case "telegram" -> new TelegramChannel(registry, clock, "test", "test-value");
            case "messenger" -> new MessengerChannel(registry, clock, "test", "test-value");
            case "whatsapp" -> new WhatsAppChannel(registry, clock, "test", "123", "test-value");
            default -> throw new AssertionError();
          };
      assertEquals(item.get("name").textValue(), provider.name());
      assertEquals(item.required("features"), json.valueToTree(provider.listSupportedFeatures()));
      assertEquals(64, item.required("input").size());
      for (var row : item.get("input")) {
        JsonNode result;
        try {
          result = json.valueToTree(provider.parseInbound(row.get("payload")));
        } catch (IllegalArgumentException ex) {
          result = json.createObjectNode().put("error", ex.getMessage());
        }
        assertEquals(row.required("inbound"), result);
      }
      assertEquals(64, item.required("sent").size());
      for (var row : item.get("sent")) {
        var requests = new ArrayList<JsonNode>();
        new Http(registry)
            .setClient(
                (url, options) -> {
                  assertEquals("POST", options.get("method"));
                  assertEquals("manual", options.get("redirect"));
                  var request = json.createObjectNode().put("url", url);
                  var headers = (Map<?, ?>) options.get("headers");
                  assertEquals("application/json", headers.get("Content-Type"));
                  if (headers.containsKey("Authorization"))
                    request.put("authorization", headers.get("Authorization").toString());
                  request.set("body", json.valueToTree(options.get("body")));
                  requests.add(request);
                  return new Http.Response(
                      row.get("status").intValue(),
                      "",
                      Map.of(),
                      row.get("reply"),
                      new Http.Request(url));
                });
        var message = json.treeToValue(row.required("message"), Message.class);
        JsonNode result;
        try {
          result = json.valueToTree(provider.sendMessage(row.get("to").textValue(), message));
        } catch (IOException ex) {
          result = json.createObjectNode().put("error", ex.getMessage());
        }
        assertEquals(List.of(row.required("request")), requests);
        assertEquals(row.required("result"), result);
      }
      assertEquals(256, item.required("signatures").size());
      int accepted = 0;
      for (var row : item.get("signatures")) {
        var headers = new LinkedHashMap<String, String>();
        row.get("headers")
            .properties()
            .forEach(e -> headers.put(e.getKey(), e.getValue().textValue()));
        boolean valid =
            provider.verifyWebhookSignature(
                headers,
                row.get("body").textValue().getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertEquals(row.required("ok").booleanValue(), valid);
        if (valid) accepted++;
      }
      assertTrue(
          accepted
              == ("telegram".equals(provider.name())
                  ? 128
                  : ("slack".equals(provider.name()) ? 51 : 64)));
    }
  }
}
