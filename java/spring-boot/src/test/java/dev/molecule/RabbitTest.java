package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.rabbitmq.client.ConnectionFactory;
import dev.molecule.QueueService.*;
import java.net.URI;
import java.util.*;
import java.util.concurrent.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

class RabbitTest {
  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_SERVICES", matches = "true")
  void exchangeWithPublishedRabbit() throws Exception {
    var uri = URI.create(System.getenv("RABBITMQ_URL"));
    var name = "java-" + UUID.randomUUID();
    var factory = new ConnectionFactory();
    factory.setUri(uri);
    if ("/".equals(uri.getRawPath())) factory.setVirtualHost("/");
    var json = new ObjectMapper();
    try (var connection = factory.newConnection();
        var admin = connection.createChannel();
        var client = Queues.rabbit(uri)) {
      var api = new QueueService(new BondRegistry());
      api.setProvider(client);
      var queue = api.queue(name);
      try {
        var body = json.createObjectNode().put("message", "café");
        assertEquals(
            "from-java",
            api.send(
                name,
                new Message(
                    body, "from-java", 0, Map.of("origin", "java", "version", 2), null, null)));
        var process =
            new ProcessBuilder("node", "../reference/rabbit.mjs", name).inheritIO().start();
        try {
          assertTrue(process.waitFor(15, TimeUnit.SECONDS));
          assertEquals(0, process.exitValue());
        } finally {
          process.destroyForcibly();
        }
        var batch = api.receive(name, null);
        assertEquals(List.of("first", "second"), batch.stream().map(Receipt::id).toList());
        assertEquals("node", batch.getFirst().attributes().get("source"));
        assertEquals(1, batch.getFirst().body().asInt());
        assertEquals(2, batch.getLast().body().asInt());
        for (var item : batch) {
          item.ack();
          item.nack();
        }
        assertEquals(0, queue.size());
        var arrived = new CompletableFuture<String>();
        var cancel =
            api.subscribe(
                name, message -> arrived.complete(message.id()), new ReceiveOptions(1, null, null));
        try {
          queue.send(new Message(body, "delayed", .1, null, null, null));
          assertEquals("delayed", arrived.get(5, TimeUnit.SECONDS));
        } finally {
          cancel.run();
        }
      } finally {
        admin.queueDelete(name);
        admin.queueDelete(name + ".delay.100");
      }
    }
  }
}
