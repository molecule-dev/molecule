package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.sun.net.httpserver.*;
import dev.molecule.Emails.*;
import jakarta.mail.internet.MimeMessage;
import java.io.*;
import java.net.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import software.amazon.awssdk.auth.credentials.*;

class SesEmailTest {
  private final ObjectMapper json = new ObjectMapper();

  private record Request(
      String path,
      String verb,
      boolean signed,
      String from,
      JsonNode destination,
      String subject,
      String text,
      String replyTo) {}

  private final List<Request> requests = Collections.synchronizedList(new ArrayList<>());

  private void reply(HttpExchange e) throws IOException {
    try (e) {
      var headers = e.getRequestHeaders();
      var body = json.readTree(e.getRequestBody());
      var mime =
          new MimeMessage(
              jakarta.mail.Session.getInstance(new Properties()),
              new ByteArrayInputStream(body.at("/Content/Raw/Data").binaryValue()));
      var auth = headers.getFirst("Authorization");
      requests.add(
          new Request(
              e.getRequestURI().getPath(),
              e.getRequestMethod(),
              auth != null
                  && auth.startsWith("AWS4-HMAC-SHA256 Credential=fixture/")
                  && auth.contains("/us-east-1/ses/aws4_request"),
              body.required("FromEmailAddress").asText(),
              body.required("Destination"),
              mime.getSubject(),
              mime.getContent().toString().stripTrailing().replace("\r\n", "\n"),
              mime.getReplyTo()[0].toString()));
      int k = (requests.size() - 1) % 6;
      int code = k == 4 ? 403 : 200;
      var payload =
          switch (k) {
            case 4 -> "{\"message\":\"denied\"}";
            case 5 -> "{}";
            case 1 -> "{\"MessageId\":\"abc@example.test\"}";
            default -> "{\"MessageId\":\"abc\"}";
          };
      var data = payload.getBytes(UTF_8);
      e.getResponseHeaders().set("Content-Type", "application/json");
      e.sendResponseHeaders(code, data.length);
      e.getResponseBody().write(data);
    } catch (jakarta.mail.MessagingException failure) {
      throw new IOException(failure);
    }
  }

  private static List<Address> addresses(JsonNode values) {
    var list = new ArrayList<Address>();
    for (var v : values) list.add(new Address(null, v.asText()));
    return list;
  }

  @Test
  void publishedEnvelopes() throws Exception {
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/", this::reply);
    server.start();
    try {
      String origin = "http://127.0.0.1:" + server.getAddress().getPort();
      var p =
          new ProcessBuilder("node", "../reference/ses.mjs", origin)
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var suite = json.readTree(p.getInputStream());
      assertEquals(0, p.waitFor());
      assertEquals(24, suite.size());
      assertEquals(24, requests.size());
      var expected = List.copyOf(requests);
      requests.clear();
      try (var provider =
          new SesEmail(
              Map.of("AWS_SES_ENDPOINT", origin)::get,
              StaticCredentialsProvider.create(AwsBasicCredentials.create("fixture", "fixture")))) {
        for (var item : suite) {
          var m = item.get("message");
          var message =
              new Message(
                  new Address(null, m.get("from").asText()),
                  addresses(m.get("to")),
                  addresses(m.get("cc")),
                  addresses(m.get("bcc")),
                  new Address(null, m.get("replyTo").asText()),
                  m.get("subject").asText(),
                  m.get("text").asText(),
                  null,
                  List.of(),
                  null,
                  null,
                  null);
          JsonNode result;
          try {
            result = json.valueToTree(provider.sendMail(message));
          } catch (IOException ex) {
            result = json.createObjectNode().put("error", ex.getMessage());
          }
          assertEquals(item.get("result"), result);
        }
      }
      assertEquals(24, requests.size());
      for (int i = 0; i < 24; i++) {
        assertTrue(requests.get(i).signed());
        assertEquals(expected.get(i), requests.get(i));
      }
    } finally {
      server.stop(0);
    }
  }
}
