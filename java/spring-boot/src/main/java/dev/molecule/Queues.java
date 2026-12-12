package dev.molecule;

import com.fasterxml.jackson.databind.*;
import com.rabbitmq.client.*;
import dev.molecule.QueueService.*;
import java.io.*;
import java.net.URI;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.TimeoutException;

public final class Queues {
  private Queues() {}

  private static final ObjectMapper JSON = new ObjectMapper();

  public static MemoryQueues memory() {
    return new MemoryQueues();
  }

  public static URI resolveRabbitUri(java.util.function.Function<String, String> env) {
    String url = env.apply("RABBITMQ_URL");
    if (url != null && !url.isBlank()) return URI.create(url);
    String host = Objects.requireNonNullElse(env.apply("RABBITMQ_HOST"), "localhost");
    String port = Objects.requireNonNullElse(env.apply("RABBITMQ_PORT"), "5672");
    String user = Objects.requireNonNullElse(env.apply("RABBITMQ_USER"), "guest");
    String pass = Objects.requireNonNullElse(env.apply("RABBITMQ_PASSWORD"), "guest");
    String vhost = Objects.requireNonNullElse(env.apply("RABBITMQ_VHOST"), "/");
    if (!vhost.startsWith("/")) vhost = "/" + vhost;
    return URI.create("amqp://" + user + ":" + pass + "@" + host + ":" + port + vhost);
  }

  public static Rabbit rabbit(URI url) throws Exception {
    var factory = new ConnectionFactory();
    factory.setUri(url);
    if ("/".equals(url.getRawPath())) factory.setVirtualHost("/");
    var connection = factory.newConnection();
    try {
      return new Rabbit(connection);
    } catch (IOException | RuntimeException error) {
      connection.close();
      throw error;
    }
  }

  public static final class Rabbit implements QueueService.Provider, MessageQueue {
    private final Connection connection;
    private final Channel channel;
    private final Map<String, Destination> queues = new LinkedHashMap<>();

    private Rabbit(Connection connection) throws IOException {
      this.connection = connection;
      channel = connection.createChannel();
      channel.confirmSelect();
    }

    public synchronized QueueService.Queue queue(String name) {
      return queues.computeIfAbsent(name, Destination::new);
    }

    public synchronized QueueService.Queue createQueue(
        String name, QueueService.CreateOptions options) throws IOException {
      var args = new LinkedHashMap<String, Object>();
      if (options != null && options.deadLetterQueue() != null) {
        args.put("x-dead-letter-exchange", "");
        args.put("x-dead-letter-routing-key", options.deadLetterQueue().name());
      }
      if (options != null && options.messageRetentionSeconds() != null) {
        args.put("x-message-ttl", Math.round(options.messageRetentionSeconds() * 1000));
      }
      synchronized (channel) {
        channel.queueDeclare(name, true, false, false, args);
      }
      return queue(name);
    }

    public synchronized void deleteQueue(String name) throws IOException {
      synchronized (channel) {
        channel.queueDelete(name);
      }
      queues.remove(name);
    }

    public synchronized List<String> listQueues() {
      return List.copyOf(queues.keySet());
    }

    public void ping() throws IOException {
      if (!connection.isOpen() || !channel.isOpen())
        throw new IOException("RabbitMQ connection closed");
    }

    public String send(String name, Message message) throws IOException {
      return queue(name).send(message);
    }

    public String send(String name, JsonNode body) throws IOException {
      return send(name, new Message(body));
    }

    public Optional<MessageQueue.Delivery> receive(String name) throws IOException {
      var batch = queue(name).receive(new ReceiveOptions(1, null, null));
      return batch.isEmpty() ? Optional.empty() : Optional.of(batch.getFirst());
    }

    public long size(String name) throws IOException {
      return queue(name).size();
    }

    public void purge(String name) throws IOException {
      queue(name).purge();
    }

    public void close() throws IOException {
      connection.close();
    }

    private final class Destination implements QueueService.Queue {
      private final String name;

      Destination(String name) {
        this.name = name;
      }

      public String name() {
        return name;
      }

      private long declare() throws IOException {
        return channel.queueDeclare(name, true, false, false, Map.of()).getMessageCount();
      }

      public long size() throws IOException {
        synchronized (channel) {
          return declare();
        }
      }

      public void purge() throws IOException {
        synchronized (channel) {
          declare();
          channel.queuePurge(name);
        }
      }

      public String send(Message message) throws IOException {
        synchronized (channel) {
          declare();
          var id = message.id() == null ? UUID.randomUUID().toString() : message.id();
          var target = name;
          if (message.delaySeconds() > 0) {
            long delay = Math.round(message.delaySeconds() * 1000);
            target = name + ".delay." + delay;
            channel.queueDeclare(
                target,
                true,
                false,
                false,
                Map.of(
                    "x-message-ttl",
                    delay,
                    "x-dead-letter-exchange",
                    "",
                    "x-dead-letter-routing-key",
                    name));
          }
          var options =
              new AMQP.BasicProperties.Builder()
                  .deliveryMode(2)
                  .messageId(id)
                  .headers(message.attributes())
                  .build();
          channel.basicPublish("", target, options, JSON.writeValueAsBytes(message.body()));
          try {
            channel.waitForConfirmsOrDie(5000);
          } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IOException(error);
          } catch (TimeoutException error) {
            throw new IOException(error);
          }
          return id;
        }
      }

      public List<Receipt> receive(ReceiveOptions opts) throws IOException {
        synchronized (channel) {
          declare();
          int maximum = opts == null || opts.maxMessages() == null ? 10 : opts.maxMessages();
          List<Receipt> values = new ArrayList<>();
          while (values.size() < maximum) {
            var item = channel.basicGet(name, false);
            if (item == null) break;
            values.add(new Received(channel, item.getEnvelope(), item.getProps(), item.getBody()));
          }
          return values;
        }
      }

      public Runnable subscribe(Handler handler, ReceiveOptions options) {
        try {
          var consumer = connection.createChannel();
          try {
            consumer.queueDeclare(name, true, false, false, Map.of());
            if (options != null && options.maxMessages() != null)
              consumer.basicQos(options.maxMessages());
            var tag =
                consumer.basicConsume(
                    name,
                    false,
                    (consumerTag, msg) -> {
                      var receipt =
                          new Received(
                              consumer, msg.getEnvelope(), msg.getProperties(), msg.getBody());
                      try {
                        handler.handle(receipt);
                        receipt.ack();
                      } catch (Exception error) {
                        System.getLogger(Queues.class.getName())
                            .log(
                                System.Logger.Level.ERROR, "RabbitMQ message handler error", error);
                        receipt.settle(false, !msg.getEnvelope().isRedeliver());
                      }
                    },
                    consumerTag -> {});
            return () -> {
              try {
                if (consumer.isOpen()) {
                  consumer.basicCancel(tag);
                  consumer.close();
                }
              } catch (IOException | TimeoutException e) {
                throw new IllegalStateException(e);
              }
            };
          } catch (IOException | RuntimeException failure) {
            consumer.abort();
            throw failure;
          }
        } catch (IOException error) {
          throw new UncheckedIOException(error);
        }
      }
    }
  }

  private static final class Received implements Receipt {
    private final Channel channel;
    private final long tag;
    private final AMQP.BasicProperties props;
    private final JsonNode body;
    private boolean done;

    Received(Channel channel, Envelope envelope, AMQP.BasicProperties props, byte[] content) {
      this.channel = channel;
      tag = envelope.getDeliveryTag();
      this.props = props;
      JsonNode parsed;
      try {
        parsed =
            JSON.reader().with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).readTree(content);
      } catch (IOException invalid) {
        parsed =
            JSON.getNodeFactory()
                .textNode(new String(content, java.nio.charset.StandardCharsets.UTF_8));
      }
      body = parsed;
    }

    public String id() {
      return Objects.requireNonNullElse(props.getMessageId(), receiptHandle());
    }

    public String receiptHandle() {
      return Long.toString(tag);
    }

    public JsonNode body() {
      return body;
    }

    public Map<String, Object> attributes() {
      if (props.getHeaders() == null) return null;
      Map<String, Object> result = new LinkedHashMap<>();
      props
          .getHeaders()
          .forEach(
              (key, value) ->
                  result.put(key, value instanceof LongString ? value.toString() : value));
      return result;
    }

    public int receiveCount() {
      if (props.getHeaders() != null
          && props.getHeaders().get("x-death") instanceof List<?> deaths
          && !deaths.isEmpty()
          && deaths.getFirst() instanceof Map<?, ?> last
          && last.get("count") instanceof Number count) return count.intValue();
      return 1;
    }

    public Instant sentTimestamp() {
      return props.getTimestamp() == null ? null : props.getTimestamp().toInstant();
    }

    private void settle(boolean ack, boolean requeue) throws IOException {
      synchronized (channel) {
        if (done) return;
        done = true;
        if (ack) channel.basicAck(tag, false);
        else channel.basicNack(tag, false, requeue);
      }
    }

    public void ack() throws IOException {
      settle(true, false);
    }

    public void nack() throws IOException {
      settle(false, true);
    }
  }
}
