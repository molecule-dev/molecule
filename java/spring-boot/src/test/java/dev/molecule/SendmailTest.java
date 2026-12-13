package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Emails.*;
import java.io.*;
import java.nio.file.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class SendmailTest {
  @TempDir Path directory;

  private static List<Address> addresses(JsonNode values) {
    var list = new ArrayList<Address>();
    for (var v : values) list.add(new Address(null, v.asText()));
    return list;
  }

  @Test
  void publishedQueue() throws Exception {
    var capture = directory.resolve("capture");
    Files.writeString(
        capture,
        """
#!/bin/sh
set -eu
dir=$(dirname "$0")
printf '%s\\n' "$@" > "$dir/args"
cat > "$dir/body"
if [ "$4" = "decline@example.test" ]; then exit 67; fi
""");
    assertTrue(capture.toFile().setExecutable(true, true));
    var json = new ObjectMapper();
    var p =
        new ProcessBuilder("node", "../reference/sendmail.mjs", directory.toString())
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var suite = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(16, suite.size());
    var send = new Sendmail(capture.toString());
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
      Files.deleteIfExists(directory.resolve("args"));
      var expected = item.get("result");
      if (expected.has("error"))
        assertEquals(
            expected.get("error").asText(),
            assertThrows(IOException.class, () -> send.sendMail(message)).getMessage());
      else {
        var result = send.sendMail(message);
        var actual = json.valueToTree(result);
        ((com.fasterxml.jackson.databind.node.ObjectNode) actual).remove("messageId");
        assertEquals(expected, actual);
        try (var stream = Files.newInputStream(directory.resolve("body"))) {
          var mime =
              new jakarta.mail.internet.MimeMessage(
                  jakarta.mail.Session.getInstance(new Properties()), stream);
          assertEquals(result.messageId(), mime.getMessageID());
          assertEquals(message.subject(), mime.getSubject());
          assertEquals(message.text(), mime.getContent().toString().replace("\r\n", "\n"));
          assertNull(mime.getHeader("Bcc"));
        }
      }
      if (item.get("args").isNull()) assertFalse(Files.exists(directory.resolve("args")));
      else assertEquals(item.get("args").asText(), Files.readString(directory.resolve("args")));
    }
  }
}
