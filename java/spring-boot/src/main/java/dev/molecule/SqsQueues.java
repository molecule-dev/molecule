package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.QueueService.*;
import dev.molecule.QueueService.Message;
import java.io.*;
import java.net.URI;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import software.amazon.awssdk.auth.credentials.AwsCredentialsProvider;
import software.amazon.awssdk.http.urlconnection.UrlConnectionHttpClient;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.sqs.SqsClient;
import software.amazon.awssdk.services.sqs.model.*;

public final class SqsQueues implements QueueService.Provider, MessageQueue {
  private static final ObjectMapper JSON =
      new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
  private final SqsClient client;
  private final boolean autoCreate;
  private final Map<String, Destination> queues = new ConcurrentHashMap<>();
  private final Set<Thread> workers = ConcurrentHashMap.newKeySet();
  private volatile boolean closed;

  public SqsQueues(
      String region, String endpoint, boolean autoCreate, AwsCredentialsProvider credentials) {
    var builder =
        SqsClient.builder()
            .region(Region.of(region == null ? "us-east-1" : region))
            .httpClientBuilder(UrlConnectionHttpClient.builder());
    if (endpoint != null && !endpoint.isBlank()) {
      var u = URI.create(endpoint);
      if (u.getHost() == null
          || u.getRawUserInfo() != null
          || u.getQuery() != null
          || u.getFragment() != null
          || !("https".equals(u.getScheme())
              || "http".equals(u.getScheme())
                  && Set.of("127.0.0.1", "[::1]").contains(u.getHost())))
        throw new IllegalArgumentException("Invalid SQS endpoint");
      builder.endpointOverride(u);
    }
    if (credentials != null) builder.credentialsProvider(credentials);
    this.autoCreate = autoCreate;
    client = builder.build();
  }

  @Override
  public Destination queue(String name) {
    if (closed) throw new IllegalStateException("SQS client is closed");
    return queues.computeIfAbsent(name, Destination::new);
  }

  public List<String> listQueues() {
    return client.listQueues().queueUrls().stream()
        .map(s -> s.substring(s.lastIndexOf('/') + 1))
        .toList();
  }

  public Destination createQueue(String name, CreateOptions options) throws IOException {
    var fields = new LinkedHashMap<QueueAttributeName, String>();
    boolean fifo = name.endsWith(".fifo") || options != null && options.fifo();
    if (fifo) fields.put(QueueAttributeName.FIFO_QUEUE, "true");
    if (options != null) {
      if (options.visibilityTimeout() != null)
        fields.put(
            QueueAttributeName.VISIBILITY_TIMEOUT,
            Long.toString(options.visibilityTimeout().longValue()));
      if (options.messageRetentionSeconds() != null && options.messageRetentionSeconds() != 0)
        fields.put(
            QueueAttributeName.MESSAGE_RETENTION_PERIOD,
            MarketHttp.number(options.messageRetentionSeconds()));
      if (options.maxMessageSize() != null && options.maxMessageSize() != 0)
        fields.put(QueueAttributeName.MAXIMUM_MESSAGE_SIZE, options.maxMessageSize().toString());
      if (options.deadLetterQueue() != null) {
        var dlq = options.deadLetterQueue();
        var arn = queue(dlq.name()).attribute(QueueAttributeName.QUEUE_ARN);
        var policy = JSON.createObjectNode();
        if (arn != null) policy.put("deadLetterTargetArn", arn);
        policy.put("maxReceiveCount", dlq.maxReceiveCount());
        fields.put(QueueAttributeName.REDRIVE_POLICY, JSON.writeValueAsString(policy));
      }
    }
    var req =
        CreateQueueRequest.builder()
            .queueName(fifo && !name.endsWith(".fifo") ? name + ".fifo" : name);
    if (!fields.isEmpty()) req.attributes(fields);
    var result = client.createQueue(req.build());
    var q = queue(name);
    q.url = result.queueUrl();
    return q;
  }

  public void deleteQueue(String name) {
    var q = queue(name);
    client.deleteQueue(r -> r.queueUrl(q.url()));
    queues.remove(name, q);
  }

  @Override
  public void close() {
    closed = true;
    workers.forEach(Thread::interrupt);
    queues.clear();
    client.close();
  }

  @Override
  public String send(String queue, JsonNode body) throws IOException {
    return queue(queue).send(new Message(body));
  }

  @Override
  public Optional<MessageQueue.Delivery> receive(String name) throws IOException {
    return queue(name).receive(new ReceiveOptions(1, null, null)).stream()
        .map(MessageQueue.Delivery.class::cast)
        .findFirst();
  }

  @Override
  public long size(String name) {
    return queue(name).size();
  }

  @Override
  public void purge(String name) {
    queue(name).purge();
  }

  static Map<String, MessageAttributeValue> attributes(Map<String, Object> input) {
    var values = new LinkedHashMap<String, MessageAttributeValue>();
    input.forEach(
        (key, value) ->
            values.put(
                key,
                MessageAttributeValue.builder()
                    .dataType(value instanceof Number ? "Number" : "String")
                    .stringValue(
                        value instanceof Number n
                            ? MarketHttp.number(n.doubleValue())
                            : String.valueOf(value))
                    .build()));
    return values;
  }

  public final class Destination implements QueueService.Queue {
    private final String name;
    private volatile String url;

    private Destination(String name) {
      this.name = name;
    }

    @Override
    public String name() {
      return name;
    }

    private synchronized String url() {
      if (url == null)
        try {
          url = client.getQueueUrl(b -> b.queueName(name)).queueUrl();
        } catch (QueueDoesNotExistException missing) {
          if (!autoCreate) throw missing;
          url = client.createQueue(b -> b.queueName(name)).queueUrl();
        }
      return url;
    }

    private String attribute(QueueAttributeName key) {
      return client
          .getQueueAttributes(b -> b.queueUrl(url()).attributeNames(key))
          .attributes()
          .get(key);
    }

    @Override
    public long size() {
      return Long.parseLong(
          Objects.requireNonNullElse(
              attribute(QueueAttributeName.APPROXIMATE_NUMBER_OF_MESSAGES), "0"));
    }

    @Override
    public void purge() {
      client.purgeQueue(b -> b.queueUrl(url()));
    }

    private SendMessageBatchRequestEntry entry(int i, Message m, String id) throws IOException {
      var req =
          SendMessageBatchRequestEntry.builder()
              .id(Integer.toString(i))
              .messageBody(JSON.writeValueAsString(m.body()))
              .delaySeconds((int) m.delaySeconds())
              .messageGroupId(m.groupId())
              .messageDeduplicationId(
                  m.deduplicationId() != null
                      ? m.deduplicationId()
                      : url().endsWith(".fifo") ? id : null);
      if (m.attributes() != null) req.messageAttributes(attributes(m.attributes()));
      return req.build();
    }

    @Override
    public String send(Message m) throws IOException {
      String id = Objects.requireNonNullElseGet(m.id(), () -> UUID.randomUUID().toString());
      var e = entry(0, m, id);
      var req =
          SendMessageRequest.builder()
              .queueUrl(url())
              .messageBody(e.messageBody())
              .delaySeconds(e.delaySeconds())
              .messageGroupId(e.messageGroupId())
              .messageDeduplicationId(e.messageDeduplicationId());
      if (e.hasMessageAttributes()) req.messageAttributes(e.messageAttributes());
      return Objects.requireNonNullElse(client.sendMessage(req.build()).messageId(), id);
    }

    @Override
    public List<String> sendBatch(List<Message> messages) throws IOException {
      var ids = new ArrayList<String>();
      var all = new ArrayList<SendMessageBatchRequestEntry>();
      for (var m : messages)
        all.add(
            entry(
                all.size(),
                m,
                Objects.requireNonNullElseGet(m.id(), () -> UUID.randomUUID().toString())));
      for (int i = 0; i < all.size(); i += 10) {
        var batch = all.subList(i, Math.min(all.size(), i + 10));
        for (var item : client.sendMessageBatch(b -> b.queueUrl(url()).entries(batch)).successful())
          ids.add(Objects.requireNonNullElse(item.messageId(), Objects.toString(item.id(), "")));
      }
      return ids;
    }

    @Override
    public List<Receipt> receive(ReceiveOptions options) throws IOException {
      int max =
          options == null || options.maxMessages() == null
              ? 10
              : Math.min(10, options.maxMessages());
      if (max <= 0) return List.of();
      var req =
          ReceiveMessageRequest.builder()
              .queueUrl(url())
              .maxNumberOfMessages(max)
              .waitTimeSeconds(
                  options == null || options.waitTimeSeconds() == null
                      ? 0
                      : options.waitTimeSeconds().intValue())
              .messageAttributeNames("All")
              .messageSystemAttributeNames(MessageSystemAttributeName.ALL);
      if (options != null && options.visibilityTimeout() != null)
        req.visibilityTimeout(options.visibilityTimeout().intValue());
      var receipts = new ArrayList<Receipt>();
      for (var msg : client.receiveMessage(req.build()).messages())
        receipts.add(new Received(msg, url()));
      return receipts;
    }

    @Override
    public Runnable subscribe(Handler handler, ReceiveOptions options) {
      var poll =
          options == null
              ? new ReceiveOptions(null, null, 20d)
              : new ReceiveOptions(
                  options.maxMessages(),
                  options.visibilityTimeout(),
                  options.waitTimeSeconds() == null ? 20d : options.waitTimeSeconds());
      if (poll.maxMessages() != null && poll.maxMessages() <= 0)
        throw new IllegalArgumentException("Expected a positive batch size");
      var active = new java.util.concurrent.atomic.AtomicBoolean(true);
      var thread =
          Thread.ofVirtual()
              .unstarted(
                  () -> {
                    try {
                      while (!closed && active.get()) {
                        try {
                          for (var msg : receive(poll)) {
                            if (closed || !active.get()) break;
                            try {
                              handler.handle(msg);
                              msg.ack();
                            } catch (Exception failure) {
                              System.getLogger(SqsQueues.class.getName())
                                  .log(
                                      System.Logger.Level.ERROR,
                                      "SQS message handler error ("
                                          + failure.getClass().getSimpleName()
                                          + ")");
                            }
                          }
                        } catch (IOException | RuntimeException failure) {
                          if (closed || !active.get()) break;
                          System.getLogger(SqsQueues.class.getName())
                              .log(
                                  System.Logger.Level.ERROR,
                                  "SQS polling error (" + failure.getClass().getSimpleName() + ")");
                          try {
                            Thread.sleep(5000);
                          } catch (InterruptedException stopped) {
                            Thread.currentThread().interrupt();
                            break;
                          }
                        }
                      }
                    } finally {
                      workers.remove(Thread.currentThread());
                    }
                  });
      workers.add(thread);
      thread.start();
      return () -> active.set(false);
    }
  }

  private final class Received implements Receipt {
    private final software.amazon.awssdk.services.sqs.model.Message raw;
    private final String url;
    private final JsonNode body;
    private boolean settled;

    Received(software.amazon.awssdk.services.sqs.model.Message msg, String url) {
      this.raw = msg;
      this.url = url;
      JsonNode parsed;
      try {
        parsed = JSON.readTree(Objects.toString(raw.body(), "{}"));
        if (parsed.isMissingNode()) parsed = JSON.getNodeFactory().textNode(raw.body());
      } catch (IOException malformed) {
        parsed = JSON.getNodeFactory().textNode(raw.body());
      }
      body = parsed;
    }

    public JsonNode body() {
      return body;
    }

    public String id() {
      return Objects.toString(raw.messageId(), "");
    }

    public String receiptHandle() {
      return Objects.toString(raw.receiptHandle(), "");
    }

    public Map<String, Object> attributes() {
      if (!raw.hasMessageAttributes()) return null;
      var values = new LinkedHashMap<String, Object>();
      raw.messageAttributes()
          .forEach((key, v) -> values.put(key, Objects.toString(v.stringValue(), "")));
      return values;
    }

    public int receiveCount() {
      return Integer.parseInt(
          raw.attributesAsStrings().getOrDefault("ApproximateReceiveCount", "1"));
    }

    public Instant sentTimestamp() {
      String stamp = raw.attributesAsStrings().get("SentTimestamp");
      return stamp == null ? null : Instant.ofEpochMilli(Long.parseLong(stamp));
    }

    public synchronized void ack() {
      if (!settled) {
        client.deleteMessage(b -> b.queueUrl(url).receiptHandle(receiptHandle()));
        settled = true;
      }
    }

    public synchronized void nack() {
      if (!settled) {
        client.changeMessageVisibility(
            b -> b.queueUrl(url).receiptHandle(receiptHandle()).visibilityTimeout(0));
        settled = true;
      }
    }
  }
}
