package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.sun.net.httpserver.HttpServer;
import dev.molecule.MessagingChannel.*;
import dev.molecule.MessagingChannel.Provider;
import java.net.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class ActivityCaptureTest {
  final ObjectMapper mapper = new ObjectMapper();
  final Provider real =
      new Provider() {
        public String name() {
          return "fixture";
        }

        public Result sendMessage(String to, Message msg) {
          if (to.equals("bad")) throw new IllegalStateException("offline");
          return new Result("sent", Instant.now().toString());
        }

        public Inbound parseInbound(Object body) {
          return new Inbound("one", name(), null, null, body, null, Instant.now().toString());
        }

        public Features listSupportedFeatures() {
          return new Features(true, false, true, false, true);
        }

        public boolean verifyWebhookSignature(Map<String, String> headers, byte[] body) {
          return "true".equals(headers.get("test"));
        }
      };

  @Test
  void channelRouting() throws Exception {
    var registry = new BondRegistry();
    var capture = new CaptureDelivery(registry);
    var rows = new ArrayList<Object>();
    var events = new ArrayList<Object>();
    var msg = new Message("text", "Hi", null, null, "tid");
    new Activity(registry)
        .setSink(
            event -> {
              UUID.fromString(event.id());
              JsonNode result = mapper.valueToTree(event.result());
              if (event.status() == Activity.Status.captured)
                assertEquals("captured-" + event.id(), result.path("messageId").asText());
              events.add(
                  Arrays.asList(
                      event.status(),
                      event.recipient(),
                      event.summary(),
                      event.payload(),
                      result.get("error")));
            });
    for (var p : List.of(capture.channel(null), capture.channel(real))) {
      var input = p.parseInbound("msg");
      Instant.parse(input.receivedAt());
      rows.add(p.name());
      rows.add(
          Map.of("from", input.from(), "channel", input.channel(), "payload", input.payload()));
      rows.add(p.listSupportedFeatures());
      rows.add(p.verifyWebhookSignature(Map.of("test", "true"), new byte[0]));
      rows.add(p.verifyWebhookSignature(Map.of(), new byte[0]));
      for (String to : List.of("ok", "bad"))
        try {
          var result = p.sendMessage(to, msg);
          Instant.parse(result.deliveredAt());
          rows.add(result.messageId().replaceFirst("^captured-[a-f0-9-]{36}$", "captured"));
        } catch (IllegalStateException e) {
          rows.add(e.getMessage());
        }
    }
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    var bodies = new java.util.concurrent.CopyOnWriteArrayList<JsonNode>();
    server.createContext(
        "/",
        ex -> {
          try (ex) {
            if (!"Bearer fixture".equals(ex.getRequestHeaders().getFirst("Authorization"))
                || !"example".equals(ex.getRequestHeaders().getFirst("X-Molecule-App-Id"))) {
              ex.sendResponseHeaders(401, -1);
              return;
            }
            var body =
                (com.fasterxml.jackson.databind.node.ObjectNode)
                    mapper.readTree(ex.getRequestBody());
            UUID.fromString(body.path("id").asText());
            Instant.parse(body.path("timestamp").asText());
            body.remove(List.of("id", "timestamp"));
            var result = (com.fasterxml.jackson.databind.node.ObjectNode) body.path("result");
            Instant.parse(result.path("deliveredAt").asText());
            result.remove("deliveredAt");
            result.put(
                "messageId",
                result
                    .path("messageId")
                    .asText()
                    .replaceFirst("^captured-[a-f0-9-]{36}$", "captured"));
            bodies.add(body);
            ex.sendResponseHeaders(204, -1);
          }
        });
    server.start();
    try {
      String url = "http://127.0.0.1:" + server.getAddress().getPort() + "/";
      var keys = List.of("channel", "sms", "email", "webhook", "push-notifications");
      for (var mode : List.of("off", "capture", "tee")) {
        var providers =
            List.of(
                real,
                new Capture(registry).sms(null),
                new Capture(registry).email(null),
                capture.webhook(null),
                capture.push(null, null));
        for (int i = 0; i < keys.size(); i++) registry.bond(keys.get(i), providers.get(i));
        ActivityCapture.setup(
            registry, mode.equals("off") ? "" : url, mode, "fixture", "example", null);
        rows.add(
            keys.stream()
                .map(k -> registry.require(k, Object.class) == providers.get(keys.indexOf(k)))
                .toList());
        var p = registry.require("channel", Provider.class);
        rows.add(p.name());
        p.sendMessage("ok", msg);
      }
      var process =
          new ProcessBuilder("node", "../reference/activity-capture.mjs", url)
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var expected = mapper.readTree(process.getInputStream());
      assertEquals(0, process.waitFor());
      assertEquals(expected, mapper.valueToTree(Map.of("rows", rows, "events", events)));
      assertEquals(4, bodies.size());
      assertEquals(bodies.subList(0, 2), bodies.subList(2, 4));
    } finally {
      server.stop(0);
    }
  }
}
