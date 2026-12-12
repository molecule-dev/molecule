package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.time.Instant;
import java.util.*;

public final class QueueService extends RequiredBond<QueueService.Provider> {
  public record Message(
      JsonNode body,
      String id,
      double delaySeconds,
      Map<String, Object> attributes,
      String groupId,
      String deduplicationId) {
    public Message(JsonNode body) {
      this(body, null, 0, null, null, null);
    }
  }

  public record ReceiveOptions(
      Integer maxMessages, Double visibilityTimeout, Double waitTimeSeconds) {}

  public record DeadLetter(String name, int maxReceiveCount) {}

  public record CreateOptions(
      boolean fifo,
      Double visibilityTimeout,
      Double messageRetentionSeconds,
      Integer maxMessageSize,
      DeadLetter deadLetterQueue) {}

  public interface Receipt extends MessageQueue.Delivery {
    String receiptHandle();

    Map<String, Object> attributes();

    int receiveCount();

    Instant sentTimestamp();
  }

  public interface Handler {
    void handle(Receipt message) throws Exception;
  }

  public interface Queue {
    String name();

    String send(Message message) throws IOException;

    default List<String> sendBatch(List<Message> messages) throws IOException {
      var ids = new ArrayList<String>();
      for (var message : messages) ids.add(send(message));
      return ids;
    }

    List<Receipt> receive(ReceiveOptions options) throws IOException;

    Runnable subscribe(Handler handler, ReceiveOptions options);

    long size() throws IOException;

    void purge() throws IOException;
  }

  public interface Provider extends AutoCloseable {
    Queue queue(String name);

    @Override
    void close() throws IOException;
  }

  public QueueService(BondRegistry registry) {
    super(
        registry,
        "queue",
        Provider.class,
        "Queue provider not configured. Call setProvider() first.",
        true);
  }

  public Queue queue(String name) {
    return getProvider().queue(name);
  }

  public String send(String name, Message message) throws IOException {
    return queue(name).send(message);
  }

  public List<Receipt> receive(String name, ReceiveOptions options) throws IOException {
    return queue(name).receive(options);
  }

  public Runnable subscribe(String name, Handler handler, ReceiveOptions options) {
    return queue(name).subscribe(handler, options);
  }
}
