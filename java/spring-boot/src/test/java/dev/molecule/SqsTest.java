package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.QueueService.*;
import java.io.*;
import java.util.*;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import software.amazon.awssdk.auth.credentials.*;

@org.junit.jupiter.api.Timeout(value = 90, unit = TimeUnit.SECONDS)
class SqsTest {
  private final ObjectMapper json = new ObjectMapper();

  @Test
  void publishedCommands() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/sqs.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    try (var reader = p.inputReader(java.nio.charset.StandardCharsets.UTF_8)) {
      var suite = json.readTree(reader.readLine());
      var endpoint = suite.required("endpoint").asText();
      assertTrue(endpoint.matches("http://127[.]0[.]0[.]1:[0-9]+"));
      try (var provider =
          new SqsQueues(
              null,
              endpoint,
              false,
              StaticCredentialsProvider.create(AwsBasicCredentials.create("fixture", "fixture")))) {
        assertEquals(suite.get("names"), json.valueToTree(provider.listQueues()));
        assertEquals(3, suite.required("cases").size());
        for (var item : suite.get("cases")) {
          String name = item.get("name").textValue();
          var options = json.treeToValue(item.get("opts"), CreateOptions.class);
          var queue = options == null ? provider.queue(name) : provider.createQueue(name, options);
          assertSame(queue, provider.queue(name));
          var messages = new ArrayList<Message>();
          var ids = new ArrayList<String>();
          for (var row : item.get("messages")) {
            var m = json.treeToValue(row, Message.class);
            messages.add(m);
            ids.add(queue.send(m));
          }
          assertEquals(23, ids.size());
          assertEquals(item.get("ids"), json.valueToTree(ids));
          assertEquals(item.get("batch"), json.valueToTree(queue.sendBatch(messages)));
          assertEquals(item.get("size").longValue(), queue.size());
          var receipts = json.createArrayNode();
          for (int n : List.of(0, 1, 2, 15)) {
            var received = queue.receive(new ReceiveOptions(n, 10d, 2d));
            for (int i = 0; i < received.size(); i++) {
              var r = received.get(i);
              var result =
                  receipts
                      .addObject()
                      .put("id", r.id())
                      .put("receiptHandle", r.receiptHandle())
                      .put("receiveCount", r.receiveCount())
                      .put("sentTimestamp", JsonOutput.iso(r.sentTimestamp()));
              result.set("body", r.body());
              result.set("attributes", json.valueToTree(r.attributes()));
              if (i == 1) r.nack();
              r.ack();
              r.nack();
            }
          }
          assertEquals(item.get("receipts"), receipts);
          queue.purge();
          provider.deleteQueue(name);
        }
      }
      p.getOutputStream().write(1);
      p.getOutputStream().close();
      var actual = json.readTree(reader.readLine());
      var expected = suite.required("requests");
      assertEquals(0, p.waitFor());
      assertTrue(expected.size() > 100);
      assertEquals(expected.size(), actual.size());
      for (int i = 0; i < actual.size(); i++)
        assertEquals(expected.get(i), actual.get(i), "command " + i);
    } finally {
      if (p.isAlive()) p.destroyForcibly();
    }
  }
}
