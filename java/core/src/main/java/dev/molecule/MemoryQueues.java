package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import dev.molecule.QueueService.*;
import dev.molecule.QueueService.Queue;
import java.io.IOException;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;

/** One monitor protects subscriptions, leases, FIFO groups and transfers between queues. */
public final class MemoryQueues implements QueueService.Provider, MessageQueue {
  private final Map<String, Channel> channels = new LinkedHashMap<>();
  private final Clock clock;
  private final double visibility, redelivery, failed;
  private final int attempts;

  public MemoryQueues() {
    this(Clock.systemUTC(), 30, 3, 0, 1);
  }

  public MemoryQueues(
      Clock clock, double visibility, int attempts, double redelivery, double failed) {
    this.clock = clock;
    this.visibility = visibility;
    this.attempts = attempts;
    this.redelivery = redelivery;
    this.failed = failed;
  }

  public Queue queue(String name) {
    return createQueue(name, null);
  }

  public synchronized Queue createQueue(String name, CreateOptions options) {
    return channels.computeIfAbsent(
        name,
        k ->
            new Channel(
                k, options == null ? new CreateOptions(false, null, null, null, null) : options));
  }

  public synchronized List<String> listQueues() {
    return List.copyOf(channels.keySet());
  }

  public synchronized void deleteQueue(String name) {
    Channel removed = channels.remove(name);
    if (removed != null) removed.stop();
  }

  public synchronized void close() {
    channels.values().forEach(Channel::stop);
    channels.clear();
  }

  public String send(String name, JsonNode body) throws IOException {
    return queue(name).send(new Message(body));
  }

  public Optional<Delivery> receive(String name) throws IOException {
    var messages = queue(name).receive(new ReceiveOptions(1, null, null));
    if (messages.isEmpty()) return Optional.empty();
    var value = messages.getFirst();
    return Optional.of(
        new Delivery() {
          private boolean done;

          public String id() {
            return value.id();
          }

          public JsonNode body() {
            return value.body();
          }

          public synchronized void ack() throws IOException {
            if (!done) value.ack();
            done = true;
          }

          public synchronized void nack() throws IOException {
            if (!done) value.nack();
            done = true;
          }
        });
  }

  public long size(String name) throws IOException {
    return queue(name).size();
  }

  public void purge(String name) throws IOException {
    queue(name).purge();
  }

  private static long millis(double seconds) {
    return (long) (seconds * 1000);
  }

  private static String uuid() {
    return UUID.randomUUID().toString();
  }

  private static final class Entry {
    final String id, group;
    final JsonNode body;
    final Map<String, Object> attributes;
    final long sent;
    long visible, leased;
    int count;
    String receipt;

    Entry(Message m, long now) {
      id = m.id() == null ? uuid() : m.id();
      body = m.body().deepCopy();
      sent = now;
      visible = now + millis(m.delaySeconds());
      attributes = m.attributes() == null ? null : Map.copyOf(m.attributes());
      group = m.groupId() == null ? "" : m.groupId();
    }
  }

  private record Dedup(String id, long expires) {}

  private final class Channel implements Queue {
    private final List<Entry> messages = new ArrayList<>();
    private final Set<Thread> workers = new HashSet<>();
    private final Map<String, Dedup> recent = new HashMap<>();
    private final String name;
    private final CreateOptions options;
    private boolean closed;

    Channel(String name, CreateOptions options) {
      this.name = name;
      this.options = options;
    }

    public String name() {
      return name;
    }

    private void open() {
      if (closed) throw new IllegalStateException("Memory queue \"" + name + "\" is closed");
    }

    public String send(Message message) {
      synchronized (MemoryQueues.this) {
        open();
        long now = clock.millis();
        var key = message.deduplicationId();
        boolean unique = options.fifo() && key != null && !key.isEmpty();
        if (unique) {
          recent.values().removeIf(value -> value.expires() <= now);
          var prior = recent.get(key);
          if (prior != null) return prior.id();
        }
        var item = new Entry(message, now);
        messages.add(item);
        if (unique) recent.put(key, new Dedup(item.id, now + 300000));
        MemoryQueues.this.notifyAll();
        return item.id;
      }
    }

    private final class Lease implements Receipt {
      private final Entry item;
      private final String handle = uuid();
      private final int count;
      private final JsonNode copy;

      Lease(Entry item) {
        this.item = item;
        item.receipt = handle;
        count = ++item.count;
        copy = item.body.deepCopy();
      }

      public String id() {
        return item.id;
      }

      public String receiptHandle() {
        return handle;
      }

      public int receiveCount() {
        return count;
      }

      public Instant sentTimestamp() {
        return Instant.ofEpochMilli(item.sent);
      }

      public Map<String, Object> attributes() {
        return item.attributes;
      }

      public JsonNode body() {
        return copy;
      }

      public void ack() {
        settle(null);
      }

      public void nack() {
        settle(redelivery);
      }

      void settle(Double delay) {
        synchronized (MemoryQueues.this) {
          if (!handle.equals(item.receipt) || !messages.contains(item)) return;
          if (delay == null) messages.remove(item);
          else {
            item.leased = 0;
            item.visible = clock.millis() + millis(delay);
          }
          MemoryQueues.this.notifyAll();
        }
      }
    }

    private List<Receipt> lease(int maximum, long duration, long now) throws IOException {
      List<Receipt> result = new ArrayList<>();
      Set<String> blocked = new HashSet<>();
      if (options.fifo()) for (var m : messages) if (m.leased > now) blocked.add(m.group);
      for (var m : List.copyOf(messages)) {
        if (result.size() >= maximum) break;
        if (m.leased > now) continue;
        if (options.messageRetentionSeconds() != null
            && m.sent + millis(options.messageRetentionSeconds()) <= now) {
          messages.remove(m);
          continue;
        }
        if (options.fifo() && !blocked.add(m.group)) continue;
        if (m.visible > now) continue;
        var dlq = options.deadLetterQueue();
        if (m.count >= (dlq == null ? attempts : dlq.maxReceiveCount())) {
          messages.remove(m);
          if (dlq != null && !name.equals(dlq.name()))
            queue(dlq.name()).send(new Message(m.body, m.id, 0, m.attributes, m.group, null));
          continue;
        }
        m.leased = now + duration;
        result.add(new Lease(m));
      }
      return result;
    }

    public List<Receipt> receive(ReceiveOptions opts) throws IOException {
      int maximum = opts == null || opts.maxMessages() == null ? 10 : opts.maxMessages();
      double timeout =
          options.visibilityTimeout() == null ? visibility : options.visibilityTimeout();
      long duration =
          millis(
              opts == null || opts.visibilityTimeout() == null
                  ? timeout
                  : opts.visibilityTimeout());
      long waitMs =
          opts == null || opts.waitTimeSeconds() == null ? 0 : millis(opts.waitTimeSeconds());
      long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(waitMs);
      synchronized (MemoryQueues.this) {
        while (!closed) {
          long now = clock.millis();
          var batch = lease(maximum, duration, now);
          long remaining = deadline - System.nanoTime();
          if (!batch.isEmpty() || remaining <= 0) return batch;
          long delay = Math.max(1, TimeUnit.NANOSECONDS.toMillis(remaining));
          for (var m : messages) {
            long due = Math.max(m.visible, m.leased);
            if (due > now) delay = Math.min(delay, due - now);
          }
          try {
            MemoryQueues.this.wait(delay);
          } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return List.of();
          }
        }
        return List.of();
      }
    }

    public Runnable subscribe(Handler handler, ReceiveOptions opts) {
      synchronized (MemoryQueues.this) {
        open();
        int parallelism = opts == null || opts.maxMessages() == null ? 1 : opts.maxMessages();
        var group = new ArrayList<Thread>();
        var poll = new ReceiveOptions(1, opts == null ? null : opts.visibilityTimeout(), 30.0);
        for (int i = 0; i < parallelism; i++) {
          Thread worker =
              Thread.ofVirtual()
                  .unstarted(
                      () -> {
                        while (!Thread.currentThread().isInterrupted()) {
                          try {
                            synchronized (MemoryQueues.this) {
                              if (closed || !workers.contains(Thread.currentThread())) return;
                            }
                            var result = receive(poll);
                            if (result.isEmpty()) continue;
                            var value = (Lease) result.getFirst();
                            try {
                              handler.handle(value);
                              value.ack();
                            } catch (Exception failure) {
                              value.settle(failed);
                              if (failure instanceof InterruptedException)
                                Thread.currentThread().interrupt();
                              System.getLogger(MemoryQueues.class.getName())
                                  .log(
                                      System.Logger.Level.WARNING, "Queue handler failed", failure);
                            }
                          } catch (IOException failure) {
                            throw new java.io.UncheckedIOException(failure);
                          }
                        }
                      });
          group.add(worker);
          workers.add(worker);
          worker.start();
        }
        return () -> {
          synchronized (MemoryQueues.this) {
            workers.removeAll(group);
            group.forEach(Thread::interrupt);
          }
        };
      }
    }

    public long size() {
      synchronized (MemoryQueues.this) {
        return messages.size();
      }
    }

    public void purge() {
      synchronized (MemoryQueues.this) {
        messages.clear();
        MemoryQueues.this.notifyAll();
      }
    }

    private void stop() {
      closed = true;
      workers.forEach(Thread::interrupt);
      workers.clear();
      messages.clear();
      recent.clear();
      MemoryQueues.this.notifyAll();
    }
  }
}
