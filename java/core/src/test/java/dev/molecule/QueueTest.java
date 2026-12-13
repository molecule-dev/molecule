package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.QueueService.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import org.junit.jupiter.api.Test;

class QueueTest {
  private static final ObjectMapper JSON = new ObjectMapper();

  private static Message message(String id, String group, double delay) {
    return new Message(
        JSON.createObjectNode().put("id", id), id, delay, Map.of("source", "x"), group, id);
  }

  private static List<Receipt> take(QueueService api, List<Object> rows, String name)
      throws Exception {
    var batch = api.receive(name, null);
    rows.add(
        batch.stream()
            .map(
                m ->
                    List.of(
                        m.id(),
                        m.body().required("id").asText(),
                        m.attributes().get("source"),
                        m.receiveCount(),
                        m.sentTimestamp().toEpochMilli(),
                        m.receiptHandle().length()))
            .toList());
    return batch;
  }

  @Test
  void publishedQueue() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/queue.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var expected = JSON.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock =
        new Clock() {
          long now = 1000000;

          public ZoneId getZone() {
            return ZoneOffset.UTC;
          }

          public Clock withZone(ZoneId zone) {
            return Clock.fixed(instant(), zone);
          }

          public Instant instant() {
            return Instant.ofEpochMilli(now);
          }
        };
    var rows = new ArrayList<Object>();
    var api = new QueueService(new BondRegistry());
    rows.add(api.hasProvider());
    rows.add(assertThrows(IllegalStateException.class, api::getProvider).getMessage());
    var provider = new MemoryQueues(clock, 30, 3, 0, 1);
    try (provider) {
      api.setProvider(provider);
      rows.add(api.hasProvider());
      rows.add(api.getProvider() == provider);
      var q =
          provider.createQueue(
              "work", new CreateOptions(true, 2.0, null, null, new DeadLetter("dead", 2)));
      rows.add(q == api.queue("work"));
      rows.add(q.name());
      rows.add(provider.listQueues());
      var initial = message("a", "1", 1);
      rows.add(api.send("work", initial));
      ((com.fasterxml.jackson.databind.node.ObjectNode) initial.body()).put("id", "changed");
      rows.add(
          q.sendBatch(List.of(message("a", "1", 0), message("b", "1", 0), message("c", "2", 0))));
      rows.add(q.size());
      take(api, rows, "work").getFirst().ack();
      clock.now += 1000;
      var first = take(api, rows, "work").getFirst();
      ((com.fasterxml.jackson.databind.node.ObjectNode) first.body()).put("id", "changed");
      take(api, rows, "work");
      clock.now += 2000;
      var again = take(api, rows, "work").getFirst();
      first.ack();
      rows.add(!first.receiptHandle().equals(again.receiptHandle()));
      rows.add(q.size());
      again.nack();
      take(api, rows, "work");
      take(api, rows, "dead");
      take(api, rows, "work");
      q.purge();
      rows.add(q.size());
      rows.add(provider.listQueues());
      provider.deleteQueue("work");
      rows.add(
          assertThrows(IllegalStateException.class, () -> q.send(message("d", "1", 0)))
              .getMessage());
      rows.add(q.receive(null));
      rows.add(provider.listQueues());
      var expired =
          provider.createQueue("expired", new CreateOptions(false, null, 1.0, null, null));
      expired.send(message("e", "1", 0));
      clock.now += 1000;
      rows.add(expired.receive(null));
      rows.add(expired.size());
      var handled = new CompletableFuture<String>();
      var unsubscribe = api.subscribe("subscription", m -> handled.complete(m.id()), null);
      api.send("subscription", message("f", "1", 0));
      rows.add(handled.get(3, TimeUnit.SECONDS));
      var subscription = api.queue("subscription");
      for (int i = 0; i < 100 && subscription.size() != 0; i++) Thread.sleep(10);
      unsubscribe.run();
      rows.add(subscription.size());
    }
    rows.add(provider.listQueues());
    assertEquals(expected, JSON.readTree(JSON.writeValueAsBytes(rows)));
  }
}
