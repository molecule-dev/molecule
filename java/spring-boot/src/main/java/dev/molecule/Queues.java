package dev.molecule;

import com.fasterxml.jackson.databind.*;
import com.rabbitmq.client.*;
import java.io.IOException;
import java.net.URI;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;

public final class Queues {
  private Queues() {}

  private static final ObjectMapper JSON = new ObjectMapper();

  private record Entry(String id, JsonNode body) {}

  @FunctionalInterface
  private interface Settle {
    void accept(boolean ack) throws IOException;
  }

  private static MessageQueue.Delivery delivery(Entry entry, Settle settle) {
    return new MessageQueue.Delivery() {
      private final AtomicBoolean done = new AtomicBoolean();

      public String id() {
        return entry.id();
      }

      public JsonNode body() {
        return entry.body();
      }

      private void finish(boolean success) throws IOException {
        if (done.compareAndSet(false, true)) settle.accept(success);
      }

      public void ack() throws IOException {
        finish(true);
      }

      public void nack() throws IOException {
        finish(false);
      }
    };
  }

  public static MessageQueue memory() {
    return new MessageQueue() {
      private final Map<String, Deque<Entry>> queues = new ConcurrentHashMap<>();

      private Deque<Entry> queue(String name) {
        return queues.computeIfAbsent(name, k -> new ConcurrentLinkedDeque<>());
      }

      public String send(String name, JsonNode body) {
        var e = new Entry(UUID.randomUUID().toString(), body.deepCopy());
        queue(name).add(e);
        return e.id();
      }

      public Optional<Delivery> receive(String name) {
        var q = queue(name);
        return Optional.ofNullable(q.pollFirst())
            .map(
                e ->
                    delivery(
                        e,
                        ack -> {
                          if (!ack) q.addFirst(e);
                        }));
      }

      public long size(String name) {
        return queue(name).size();
      }

      public void purge(String name) {
        queue(name).clear();
      }

      public void close() {
        queues.clear();
      }
    };
  }

  public static MessageQueue rabbit(URI url) throws Exception {
    var factory = new ConnectionFactory();
    factory.setUri(url);
    if ("/".equals(url.getRawPath())) factory.setVirtualHost("/");
    var connection = factory.newConnection();
    Channel channel;
    try {
      channel = connection.createChannel();
      channel.confirmSelect();
    } catch (IOException e) {
      connection.close();
      throw e;
    }
    return new MessageQueue() {
      private long declare(String name) throws IOException {
        return channel.queueDeclare(name, true, false, false, Map.of()).getMessageCount();
      }

      public synchronized String send(String name, JsonNode body) throws IOException {
        declare(name);
        var id = UUID.randomUUID().toString();
        channel.basicPublish(
            "",
            name,
            new AMQP.BasicProperties.Builder()
                .contentType("application/json")
                .deliveryMode(2)
                .messageId(id)
                .build(),
            JSON.writeValueAsBytes(body));
        try {
          channel.waitForConfirmsOrDie(5000);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          throw new IOException(e);
        } catch (TimeoutException e) {
          throw new IOException(e);
        }
        return id;
      }

      public synchronized Optional<Delivery> receive(String name) throws IOException {
        declare(name);
        var item = channel.basicGet(name, false);
        if (item == null) return Optional.empty();
        long tag = item.getEnvelope().getDeliveryTag();
        var entry = new Entry(item.getProps().getMessageId(), JSON.readTree(item.getBody()));
        return Optional.of(
            delivery(
                entry,
                ack -> {
                  synchronized (this) {
                    if (ack) channel.basicAck(tag, false);
                    else channel.basicNack(tag, false, true);
                  }
                }));
      }

      public synchronized long size(String name) throws IOException {
        return declare(name);
      }

      public synchronized void purge(String name) throws IOException {
        declare(name);
        channel.queuePurge(name);
      }

      public void close() throws IOException {
        connection.close();
      }
    };
  }
}
