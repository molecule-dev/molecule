package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.sun.net.httpserver.*;
import jakarta.mail.internet.*;
import java.io.*;
import java.net.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class MailgunTest {
  private final ObjectMapper json = new ObjectMapper();
  private final List<JsonNode> requests = Collections.synchronizedList(new ArrayList<>());

  private void reply(HttpExchange e) throws IOException {
    try (e) {
      var headers = e.getRequestHeaders();
      if (!okhttp3.Credentials.basic("api", "fixture").equals(headers.getFirst("Authorization"))) {
        e.sendResponseHeaders(401, -1);
        return;
      }
      var request =
          json.createObjectNode()
              .put("path", e.getRequestURI().toString())
              .put("method", e.getRequestMethod());
      var values = request.putObject("values");
      var parts =
          new MimeMultipart(
              new jakarta.mail.util.ByteArrayDataSource(
                  e.getRequestBody(), headers.getFirst("Content-Type")));
      for (int i = 0; i < parts.getCount(); i++) {
        var part = parts.getBodyPart(i);
        String key =
            new ContentDisposition(part.getHeader("Content-Disposition")[0]).getParameter("name");
        String data = new String(part.getInputStream().readAllBytes(), UTF_8);
        if (part.getFileName() != null)
          values
              .putObject(key)
              .put("filename", part.getFileName())
              .put("contentType", part.getContentType())
              .put("content", data);
        else values.put(key, data);
      }
      requests.add(request);
      byte[] body = "{\"id\":\"<fixture@example.test>\",\"message\":\"Queued\"}".getBytes(UTF_8);
      e.getResponseHeaders().set("Content-Type", "application/json");
      e.sendResponseHeaders(200, body.length);
      e.getResponseBody().write(body);
    } catch (jakarta.mail.MessagingException failure) {
      throw new IOException(failure);
    }
  }

  @Test
  void publishedForms() throws Exception {
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/", this::reply);
    server.start();
    try {
      var fixtures = new EmailHttpTest();
      for (var domain : List.of("example.test", "sandboxsample.mailgun.org")) {
        var p =
            new ProcessBuilder("node", "../reference/mailgun.mjs", domain)
                .redirectError(ProcessBuilder.Redirect.INHERIT)
                .start();
        var suite = json.readTree(p.getInputStream());
        assertEquals(0, p.waitFor());
        assertEquals(24, suite.size());
        int i = 0;
        for (var item : suite) {
          var env =
              Map.of(
                  "MAILGUN_API_HOST",
                  "http://127.0.0.1:" + server.getAddress().getPort(),
                  "MAILGUN_API_KEY",
                  "fixture",
                  "MAILGUN_DOMAIN",
                  domain,
                  "MAILGUN_TEST_MODE",
                  String.valueOf(i++ % 2 == 0));
          var provider = new Mailgun(env::get);
          var result = provider.sendMail(fixtures.message(item.get("message")));
          assertEquals(item.get("result"), json.valueToTree(result));
          assertEquals(item.get("request"), requests.getLast());
        }
      }
      assertEquals(48, requests.size());
    } finally {
      server.stop(0);
    }
  }
}
