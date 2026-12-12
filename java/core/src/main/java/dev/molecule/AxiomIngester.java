package dev.molecule;

import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.net.*;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import java.util.concurrent.locks.*;
import java.util.function.*;

public final class AxiomIngester implements AutoCloseable {
  public record Config(
      String token,
      String dataset,
      String orgId,
      String edgeUrl,
      Integer maxBatchEvents,
      Integer maxBatchBytes,
      Integer maxQueueEvents,
      Integer maxQueueBytes,
      Integer maxRetries,
      Integer retryBaseMs,
      Integer timeoutMs,
      Integer flushIntervalMs,
      Map<String, Object> stamp) {
    @Override
    public String toString() {
      return "Axiom settings [REDACTED]";
    }
  }

  public record Stats(long queued, long sent, long dropped, int pending) {}

  private record Line(String text, int size) {}

  private static final ObjectMapper JSON = new ObjectMapper();
  private final Clock clock;
  private final String dataset, url;
  private final Map<String, String> headers;
  private final Map<String, Object> stamp;
  private final int batchEvents,
      batchBytes,
      queueEvents,
      queueBytes,
      retries,
      baseMs,
      timeoutMs,
      flushMs;
  private final HttpClient client;
  private final Deque<Line> lines = new ArrayDeque<>();
  private final ScheduledExecutorService worker =
      Executors.newSingleThreadScheduledExecutor(Thread.ofVirtual().name("axiom").factory());
  private final ReentrantLock sending = new ReentrantLock();
  private final AtomicBoolean scheduled = new AtomicBoolean();
  private final UnaryOperator<Map<String, Object>> beforeSend;
  private final Consumer<String> warnings;
  private final Map<String, Long> lastWarning = new HashMap<>();
  private ScheduledFuture<?> timer;
  private volatile boolean closed, stopped;
  private volatile Thread sender;
  private long bytes, queued, sent, dropped;

  private static String clean(String s) {
    return Objects.toString(s, "").strip();
  }

  public static String ingestUrl(String dataset, String edgeUrl) {
    String
        name =
            MarketHttp.encode(dataset)
                .replace("+", "%20")
                .replace("%7E", "~")
                .replace("%21", "!")
                .replace("%27", "'")
                .replace("%28", "(")
                .replace("%29", ")"),
        edge = clean(edgeUrl).replaceFirst("/+$", "");
    return edge.isEmpty()
        ? "https://api.axiom.co/v1/datasets/" + name + "/ingest"
        : edge + "/v1/ingest/" + name;
  }

  public AxiomIngester(
      Config c,
      Clock clock,
      UnaryOperator<Map<String, Object>> beforeSend,
      Consumer<String> warnings) {
    this.clock = clock;
    this.beforeSend = beforeSend;
    this.warnings = warnings;
    String token = clean(c.token()), org = clean(c.orgId());
    dataset = token.isEmpty() || clean(c.dataset()).isEmpty() ? null : clean(c.dataset());
    url = enabled() ? ingestUrl(dataset, c.edgeUrl()) : null;
    headers = new HashMap<>();
    headers.put("authorization", "Bearer " + token);
    headers.put("content-type", "application/x-ndjson");
    if (!org.isEmpty()) headers.put("x-axiom-org-id", org);
    stamp = c.stamp() == null ? Map.of() : new LinkedHashMap<>(c.stamp());
    batchEvents = Math.clamp(Objects.requireNonNullElse(c.maxBatchEvents(), 500), 1, 10000);
    batchBytes = Math.max(1024, Objects.requireNonNullElse(c.maxBatchBytes(), 1000000));
    queueEvents = Math.max(1, Objects.requireNonNullElse(c.maxQueueEvents(), 10000));
    queueBytes = Math.max(batchBytes, Objects.requireNonNullElse(c.maxQueueBytes(), 32000000));
    retries = Math.max(0, Objects.requireNonNullElse(c.maxRetries(), 4));
    baseMs = Math.max(1, Objects.requireNonNullElse(c.retryBaseMs(), 500));
    timeoutMs = Math.max(100, Objects.requireNonNullElse(c.timeoutMs(), 10000));
    flushMs = Math.max(50, Objects.requireNonNullElse(c.flushIntervalMs(), 2000));
    client = enabled() ? HttpClient.newHttpClient() : null;
  }

  public boolean enabled() {
    return dataset != null;
  }

  public String dataset() {
    return dataset;
  }

  public synchronized Stats stats() {
    return new Stats(queued, sent, dropped, lines.size());
  }

  private synchronized void drop(int n, String reason) {
    dropped += n;
    if (warnings == null) return;
    long now = clock.millis();
    if (lastWarning.containsKey(reason) && now - lastWarning.get(reason) < 60000) return;
    lastWarning.put(reason, now);
    warnings.accept("Axiom: " + reason);
  }

  public synchronized void ingest(Map<String, Object> event) {
    if (!enabled()) return;
    if (closed) {
      drop(1, "event after shutdown");
      return;
    }
    Line line;
    try {
      var doc = new LinkedHashMap<>(stamp);
      doc.putAll(event);
      doc.putIfAbsent("_time", HttpAnalytics.iso(clock.instant()));
      Map<String, Object> filtered = beforeSend == null ? doc : beforeSend.apply(doc);
      if (filtered == null) return;
      if (lines.size() >= queueEvents) {
        drop(1, "queue full");
        return;
      }
      String text = JSON.writeValueAsString(safeValue(filtered));
      line = new Line(text, text.getBytes(StandardCharsets.UTF_8).length + 1);
    } catch (Exception ex) {
      drop(1, "could not serialize event");
      return;
    }
    if (line.size() > batchBytes || line.size() + bytes > queueBytes) {
      drop(1, "byte limit exceeded");
      return;
    }
    lines.addLast(line);
    bytes += line.size();
    queued++;
    if (timer == null)
      timer = worker.scheduleWithFixedDelay(this::flush, flushMs, flushMs, TimeUnit.MILLISECONDS);
    if (lines.size() >= batchEvents && scheduled.compareAndSet(false, true))
      worker.execute(
          () -> {
            try {
              flush();
            } finally {
              scheduled.set(false);
            }
          });
  }

  private synchronized List<String> take() {
    var result = new ArrayList<String>();
    int size = 0;
    while (!lines.isEmpty()
        && result.size() < batchEvents
        && lines.getFirst().size() <= batchBytes - size) {
      var line = lines.removeFirst();
      size += line.size();
      bytes -= line.size();
      result.add(line.text());
    }
    return result;
  }

  public static Long retryAfterMs(String value, Clock clock) {
    String s = clean(value);
    if (s.matches("\\d+(\\.\\d+)?")) {
      double ms = Double.parseDouble(s) * 1000;
      return Double.isFinite(ms) ? (long) Math.min(ms, 60000) : null;
    }
    try {
      return Math.clamp(
          ZonedDateTime.parse(s, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli()
              - clock.millis(),
          0L,
          60000L);
    } catch (DateTimeException e) {
      return null;
    }
  }

  private boolean send(List<String> batch, int attempts) {
    int count = batch.size();
    try {
      var request = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofMillis(timeoutMs));
      headers.forEach(request::header);
      var post =
          request.POST(HttpRequest.BodyPublishers.ofString(String.join("\n", batch))).build();
      for (int i = 0; i <= attempts && !stopped; i++) {
        long wait = Math.min(Integer.MAX_VALUE, (long) baseMs << Math.min(30, i));
        try {
          var response = client.send(post, HttpResponse.BodyHandlers.ofString());
          int status = response.statusCode();
          if (status >= 200 && status < 300) {
            int failed = 0;
            try {
              failed = Math.clamp(JSON.readTree(response.body()).path("failed").asInt(), 0, count);
            } catch (IOException ignored) {
              /* Axiom may return a successful empty or non-JSON response. */
            }
            synchronized (this) {
              sent += count - failed;
              if (failed > 0) drop(failed, "partial ingestion");
            }
            return true;
          }
          if (status != 429 && status < 500) {
            drop(count, "refused batch (" + status + ")");
            return false;
          }
          if (status == 429 || status == 503) {
            var asked =
                retryAfterMs(response.headers().firstValue("retry-after").orElse(null), clock);
            if (asked != null) wait = Math.max(baseMs, asked);
          }
        } catch (IOException e) {
          if (i == attempts) break;
        }
        if (i < attempts && !stopped) Thread.sleep(wait);
      }
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } catch (IllegalArgumentException ex) {
      drop(count, "invalid ingestion endpoint");
      return false;
    }
    drop(count, "delivery failed");
    return false;
  }

  private void drain(boolean finishing) {
    sending.lock();
    try {
      sender = Thread.currentThread();
      while (!stopped) {
        var batch = take();
        if (batch.isEmpty()) break;
        if (!send(batch, finishing ? 0 : retries) && !finishing) break;
      }
    } finally {
      sender = null;
      sending.unlock();
    }
  }

  public void flush() {
    if (enabled() && !closed) drain(false);
  }

  public void shutdown(long deadlineMs) {
    synchronized (this) {
      if (closed) return;
      closed = true;
      if (timer != null) timer.cancel(false);
    }
    try {
      if (deadlineMs > 0 && enabled())
        worker.submit(() -> drain(true)).get(deadlineMs, TimeUnit.MILLISECONDS);
    } catch (TimeoutException e) {
      stopped = true;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } catch (ExecutionException e) {
      throw new IllegalStateException(e.getCause());
    } finally {
      stopped = true;
      var active = sender;
      if (active != null) active.interrupt();
      worker.shutdownNow();
      if (client != null) client.shutdownNow();
      synchronized (this) {
        if (!lines.isEmpty()) drop(lines.size(), "shutdown deadline");
        lines.clear();
        bytes = 0;
      }
    }
  }

  @Override
  public void close() {
    shutdown(5000);
  }

  static Object safeValue(Object value) {
    return safeValue(value, new IdentityHashMap<>());
  }

  private static Object safeValue(Object value, IdentityHashMap<Object, Boolean> seen) {
    if (value instanceof java.math.BigInteger n) return n.toString();
    if (value == null
        || value instanceof Number
        || value instanceof Boolean
        || value instanceof String
        || value instanceof Enum<?>) return value;
    if (seen.put(value, true) != null) return "[Circular]";
    if (value instanceof Throwable e) {
      var error = new LinkedHashMap<String, Object>();
      error.put("name", e.getClass().getSimpleName());
      error.put("message", e.getMessage());
      var stack = new StringWriter();
      e.printStackTrace(new PrintWriter(stack));
      error.put("stack", stack.toString());
      if (e.getCause() != null) error.put("cause", safeValue(e.getCause(), seen));
      return error;
    }
    if (value instanceof Map<?, ?> map) {
      var result = new LinkedHashMap<String, Object>();
      map.forEach((k, v) -> result.put(String.valueOf(k), safeValue(v, seen)));
      return result;
    }
    if (value instanceof Iterable<?> values) {
      var out = new ArrayList<>();
      for (var item : values) out.add(safeValue(item, seen));
      return out;
    }
    if (value.getClass().isArray()) {
      var out = new ArrayList<>();
      for (int i = 0; i < java.lang.reflect.Array.getLength(value); i++)
        out.add(safeValue(java.lang.reflect.Array.get(value, i), seen));
      return out;
    }
    return value;
  }
}
