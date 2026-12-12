package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.sun.net.httpserver.*;
import dev.molecule.Emails.*;
import java.io.*;
import java.net.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class EmailHttpTest {
  private final ObjectMapper json = new ObjectMapper();

  private record Request(String path, String verb, boolean bearer, JsonNode body) {}

  private final List<Request> requests = Collections.synchronizedList(new ArrayList<>());

  private void reply(HttpExchange e) throws IOException {
    try (e) {
      String path = e.getRequestURI().getPath();
      var body = json.readTree(e.getRequestBody());
      requests.add(
          new Request(
              path,
              e.getRequestMethod(),
              e.getRequestHeaders().getFirst("Authorization").startsWith("Bearer "),
              body));
      if (path.equals("/emails")) {
        e.getResponseHeaders().set("Content-Type", "application/json");
        byte[] data = "{\"id\":\"resend-id\"}".getBytes(UTF_8);
        e.sendResponseHeaders(200, data.length);
        e.getResponseBody().write(data);
      } else if (path.equals("/v3/mail/send")) {
        e.getResponseHeaders().set("X-Message-Id", "sg-id");
        e.sendResponseHeaders(202, -1);
      } else e.sendResponseHeaders(404, -1);
    }
  }

  private List<Address> addresses(JsonNode n) {
    var result = new ArrayList<Address>();
    for (var a : n) result.add(json.convertValue(a, Address.class));
    return result;
  }

  Message message(JsonNode n) {
    var files = new ArrayList<Attachment>();
    for (var f : n.path("attachments"))
      files.add(
          new Attachment(
              f.get("filename").textValue(),
              new ByteArrayInputStream(f.get("content").textValue().getBytes(UTF_8)),
              f.path("contentType").textValue(),
              null,
              f.path("cid").textValue()));
    return new Message(
        json.convertValue(n.get("from"), Address.class),
        addresses(n.path("to")),
        addresses(n.path("cc")),
        addresses(n.path("bcc")),
        json.convertValue(n.get("replyTo"), Address.class),
        n.get("subject").textValue(),
        n.path("text").textValue(),
        n.path("html").textValue(),
        files,
        null,
        null,
        null);
  }

  @Test
  void publishedDeliveries() throws Exception {
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/", this::reply);
    server.start();
    try {
      String origin = "http://127.0.0.1:" + server.getAddress().getPort();
      var p =
          new ProcessBuilder("node", "../reference/email-http.mjs", origin)
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var suite = json.readTree(p.getInputStream());
      assertEquals(0, p.waitFor());
      assertEquals(96, suite.size());
      var expected = List.copyOf(requests);
      assertEquals(91, expected.size());
      requests.clear();
      for (var row : suite) {
        var name = row.get("name").textValue();
        var env =
            Map.of(
                "RESEND_FROM",
                "fallback@example.test",
                "RESEND_BASE_URL",
                origin,
                "SENDGRID_BASE_URL",
                origin,
                "SENDGRID_TEST_MODE",
                row.get("sandbox").asText(),
                "SENDGRID_API_KEY",
                "test",
                "RESEND_API_KEY",
                "test");
        var provider = new EmailHttp(name, env::get, new BondRegistry());
        JsonNode result;
        try {
          result = json.valueToTree(provider.sendMail(message(row.get("message"))));
        } catch (IOException ex) {
          result = json.createObjectNode().put("error", ex.getMessage());
        }
        assertEquals(row.get("result"), result, name);
      }
      assertEquals(expected.size(), requests.size());
      for (int i = 0; i < requests.size(); i++) {
        assertTrue(requests.get(i).bearer());
        assertEquals(expected.get(i), requests.get(i));
      }
    } finally {
      server.stop(0);
    }
  }
}
