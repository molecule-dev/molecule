package dev.molecule;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.Consumer;

/**
 * Redis queue, realtime transports (SSE, Socket.IO, Yjs), cron runners (BullMQ, node-cron), and
 * task schedulers (Cloudflare, Default, PostgreSQL advisory lock).
 */
public final class AsyncRealtimeSchedulingBonds {
  public static final String YJS_UPDATE_EVENT = "yjs:update";
  public static final String YJS_AWARENESS_EVENT = "yjs:awareness";

  private AsyncRealtimeSchedulingBonds() {}

  // ---- @molecule/api-queue-redis ----
  public static final class RedisQueue {
    private final String prefix;
    private final Map<String, Deque<QueueService.Message>> queues = new ConcurrentHashMap<>();

    public RedisQueue(String prefix) {
      this.prefix = prefix == null || prefix.isBlank() ? "bull:" : prefix;
    }

    public String keyFor(String queueName) {
      return prefix + queueName;
    }

    public String enqueue(String queueName, QueueService.Message msg) {
      String id = msg.id() == null ? UUID.randomUUID().toString() : msg.id();
      var stored =
          new QueueService.Message(
              msg.body(),
              id,
              msg.delaySeconds(),
              msg.attributes(),
              msg.groupId(),
              msg.deduplicationId());
      queues.computeIfAbsent(queueName, k -> new ConcurrentLinkedDeque<>()).addLast(stored);
      return id;
    }

    public Optional<QueueService.Message> dequeue(String queueName) {
      var q = queues.get(queueName);
      return q == null ? Optional.empty() : Optional.ofNullable(q.pollFirst());
    }

    public int size(String queueName) {
      var q = queues.get(queueName);
      return q == null ? 0 : q.size();
    }
  }

  // ---- @molecule/api-realtime-sse, @molecule/api-realtime-socketio, @molecule/api-realtime-yjs
  // ----
  public static final class RealtimeAdapters {
    public static String formatSseEvent(String event, String data, String id) {
      var sb = new StringBuilder();
      if (id != null && !id.isEmpty()) sb.append("id: ").append(id).append("\n");
      if (event != null && !event.isEmpty()) sb.append("event: ").append(event).append("\n");
      for (String line : Objects.requireNonNullElse(data, "").split("\\r?\\n", -1)) {
        sb.append("data: ").append(line).append("\n");
      }
      sb.append("\n");
      return sb.toString();
    }

    /** Socket.IO Engine.IO v4 packet formatting (42["event",payload]). */
    public static String encodeSocketIoPacket(String namespace, String event, String jsonPayload) {
      String nsPrefix =
          namespace != null && !namespace.isEmpty() && !"/".equals(namespace)
              ? namespace + ","
              : "";
      return "42" + nsPrefix + "[\"" + event + "\"," + jsonPayload + "]";
    }

    /** Deterministic 32-bit FNV-1a awareness ID matching published clientIdToAwarenessId(). */
    public static long clientIdToAwarenessId(Object clientId) {
      if (clientId instanceof Number n) {
        long v = n.longValue();
        if (v >= 0 && v <= 0xFFFFFFFFL) return fnv1a32(String.valueOf(v));
      }
      return fnv1a32(String.valueOf(clientId));
    }

    private static long fnv1a32(String input) {
      int hash = 0x811c9dc5;
      for (int i = 0; i < input.length(); i++) {
        hash ^= input.charAt(i);
        hash *= 0x01000193;
      }
      return Integer.toUnsignedLong(hash);
    }

    public static final class YjsRoom {
      private final List<byte[]> updates = new CopyOnWriteArrayList<>();
      private final Map<Long, String> awareness = new ConcurrentHashMap<>();
      private final List<Consumer<byte[]>> listeners = new CopyOnWriteArrayList<>();

      public void applyUpdate(byte[] update) {
        updates.add(Arrays.copyOf(update, update.length));
        for (var l : listeners) l.accept(update);
      }

      public List<byte[]> updates() {
        return List.copyOf(updates);
      }

      public void setAwareness(long clientId, String stateJson) {
        if (stateJson == null) awareness.remove(clientId);
        else awareness.put(clientId, stateJson);
      }

      public Map<Long, String> awareness() {
        return Map.copyOf(awareness);
      }

      public void onUpdate(Consumer<byte[]> listener) {
        listeners.add(listener);
      }
    }
  }

  // ---- Cron matcher & schedulers (cron-node-cron, cron-bullmq, scheduler-default,
  // scheduler-cloudflare, scheduler-postgresql) ----
  public static final class CronAndSchedulers {
    public static Set<Integer> parseCronField(String field, int min, int max) {
      var out = new TreeSet<Integer>();
      for (String part : field.trim().split(",")) {
        int step = 1;
        String range = part.trim();
        if (range.contains("/")) {
          String[] sp = range.split("/", 2);
          range = sp[0];
          step = Integer.parseInt(sp[1]);
          if (step <= 0) throw new IllegalArgumentException("Invalid cron step: " + part);
        }
        int start = min;
        int end = max;
        if (!"*".equals(range)) {
          if (range.contains("-")) {
            String[] bounds = range.split("-", 2);
            start = Integer.parseInt(bounds[0]);
            end = Integer.parseInt(bounds[1]);
          } else {
            start = Integer.parseInt(range);
            end = part.contains("/") ? max : start;
          }
        }
        for (int v = start; v <= end; v += step) {
          if (v >= min && v <= max) out.add(v);
        }
      }
      return out;
    }

    public static boolean cronMatches(String expression, Instant instant) {
      String[] parts = expression.trim().split("\\s+");
      if (parts.length != 5)
        throw new IllegalArgumentException("Expected 5-field cron: " + expression);
      ZonedDateTime dt = instant.atZone(ZoneOffset.UTC);
      int dow = dt.getDayOfWeek().getValue() % 7; // Sunday = 0
      return parseCronField(parts[0], 0, 59).contains(dt.getMinute())
          && parseCronField(parts[1], 0, 23).contains(dt.getHour())
          && parseCronField(parts[2], 1, 31).contains(dt.getDayOfMonth())
          && parseCronField(parts[3], 1, 12).contains(dt.getMonthValue())
          && parseCronField(parts[4], 0, 6).contains(dow);
    }

    /** Deterministic signed 32-bit advisory lock key for PostgreSQL pg_try_advisory_lock(). */
    public static int advisoryKeyForTask(String taskName) {
      int hash = 0x811c9dc5;
      byte[] bytes = Objects.requireNonNull(taskName).getBytes(StandardCharsets.UTF_8);
      for (byte b : bytes) {
        hash ^= (b & 0xff);
        hash *= 0x01000193;
      }
      return hash;
    }

    public record ScheduledTask(String name, String schedule, Runnable action, boolean enabled) {}

    public static final class TaskScheduler {
      private final String driver;
      private final Map<String, ScheduledTask> tasks = new LinkedHashMap<>();

      public TaskScheduler(String driver) {
        this.driver = driver;
      }

      public String driver() {
        return driver;
      }

      public void register(String name, String schedule, Runnable action) {
        parseCronField(schedule.trim().split("\\s+")[0], 0, 59);
        tasks.put(name, new ScheduledTask(name, schedule, action, true));
      }

      public List<String> runDue(Instant now) {
        var ran = new ArrayList<String>();
        for (var t : tasks.values()) {
          if (t.enabled() && cronMatches(t.schedule(), now)) {
            t.action().run();
            ran.add(t.name());
          }
        }
        return ran;
      }

      public boolean remove(String name) {
        return tasks.remove(name) != null;
      }
    }
  }
}
