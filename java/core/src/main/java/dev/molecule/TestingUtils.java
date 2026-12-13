package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.security.SecureRandom;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.BooleanSupplier;
import java.util.function.IntFunction;

/** Shared test mocks, spies, fixtures, and async helpers (@molecule/api-testing). */
public final class TestingUtils {
  private static final SecureRandom RNG = new SecureRandom();
  private static final String ALPHANUM = "abcdefghijklmnopqrstuvwxyz0123456789";

  private TestingUtils() {}

  public record UserFixture(
      String id, String username, String email, String name, String createdAt, String updatedAt) {}

  public record SessionFixture(String id, String userId, String deviceId, long iat, long exp) {}

  public record DeviceFixture(String id, String userId, String name, String createdAt) {}

  public static final class Spy<T, R> {
    private final List<T> calls = new CopyOnWriteArrayList<>();
    private final java.util.function.Function<T, R> impl;

    public Spy(java.util.function.Function<T, R> impl) {
      this.impl = impl;
    }

    public R invoke(T arg) {
      calls.add(arg);
      return impl == null ? null : impl.apply(arg);
    }

    public List<T> calls() {
      return List.copyOf(calls);
    }

    public int callCount() {
      return calls.size();
    }

    public void reset() {
      calls.clear();
    }
  }

  public static final class MockCache implements Cache {
    private final Map<String, JsonNode> store = new LinkedHashMap<>();

    @Override
    public Optional<JsonNode> get(String key) {
      return Optional.ofNullable(store.get(key));
    }

    @Override
    public void set(String key, JsonNode value, int ttlSeconds) {
      store.put(key, value);
    }

    @Override
    public boolean delete(String key) {
      return store.remove(key) != null;
    }

    @Override
    public void clear() {
      store.clear();
    }

    @Override
    public void close() {}
  }

  public static final class MockEmail implements Emails.Transport {
    private final List<Emails.Message> sent = new CopyOnWriteArrayList<>();

    @Override
    public Emails.Result sendMail(Emails.Message message) {
      sent.add(message);
      var accepted = message.to().stream().map(Emails.Address::address).toList();
      return new Emails.Result(accepted, List.of(), "mock-" + UUID.randomUUID(), "250 OK");
    }

    public List<Emails.Message> sent() {
      return List.copyOf(sent);
    }

    public void clear() {
      sent.clear();
    }
  }

  public static final class MockLogger {
    public record Entry(String level, String message, Object meta) {}

    private final List<Entry> entries = new CopyOnWriteArrayList<>();

    public void debug(String msg, Object meta) {
      entries.add(new Entry("debug", msg, meta));
    }

    public void info(String msg, Object meta) {
      entries.add(new Entry("info", msg, meta));
    }

    public void warn(String msg, Object meta) {
      entries.add(new Entry("warn", msg, meta));
    }

    public void error(String msg, Object meta) {
      entries.add(new Entry("error", msg, meta));
    }

    public List<Entry> entries() {
      return List.copyOf(entries);
    }

    public void clear() {
      entries.clear();
    }
  }

  public static MockCache createMockCache() {
    return new MockCache();
  }

  public static MockEmail createMockEmail() {
    return new MockEmail();
  }

  public static MemoryQueues createMockQueue() {
    return new MemoryQueues();
  }

  public static MockLogger createMockLogger() {
    return new MockLogger();
  }

  public static <T, R> Spy<T, R> createSpy(java.util.function.Function<T, R> impl) {
    return new Spy<>(impl);
  }

  public static <T> CompletableFuture<T> createDeferred() {
    return new CompletableFuture<>();
  }

  public static String randomUUID() {
    return UUID.randomUUID().toString();
  }

  public static String randomString(int length) {
    var sb = new StringBuilder(Math.max(0, length));
    for (int i = 0; i < length; i++) sb.append(ALPHANUM.charAt(RNG.nextInt(ALPHANUM.length())));
    return sb.toString();
  }

  public static String randomEmail() {
    return "test-" + randomString(8) + "@example.com";
  }

  public static UserFixture createUserFixture(String username, String email, String name) {
    String now = Instant.now().toString();
    String u = username != null ? username : "user_" + randomString(6);
    String e = email != null ? email : u + "@example.com";
    return new UserFixture(randomUUID(), u, e, name != null ? name : "Test User", now, now);
  }

  public static SessionFixture createSessionFixture(String userId) {
    long now = Instant.now().getEpochSecond();
    return new SessionFixture(
        randomUUID(), userId != null ? userId : randomUUID(), randomUUID(), now, now + 3600);
  }

  public static DeviceFixture createDeviceFixture(String userId, String name) {
    return new DeviceFixture(
        randomUUID(),
        userId != null ? userId : randomUUID(),
        name != null ? name : "Test Device",
        Instant.now().toString());
  }

  public static <T> List<T> createMany(int count, IntFunction<T> factory) {
    var out = new ArrayList<T>(Math.max(0, count));
    for (int i = 0; i < count; i++) out.add(factory.apply(i));
    return out;
  }

  public static void waitFor(BooleanSupplier condition, long timeoutMs, long intervalMs)
      throws InterruptedException {
    long deadline = System.currentTimeMillis() + Math.max(10L, timeoutMs);
    while (!condition.getAsBoolean()) {
      if (System.currentTimeMillis() >= deadline) {
        throw new AssertionError("Condition was not met within " + timeoutMs + "ms");
      }
      Thread.sleep(Math.max(5L, intervalMs));
    }
  }

  @FunctionalInterface
  public interface ThrowingRunnable {
    void run() throws Exception;
  }

  public static Throwable expectThrows(ThrowingRunnable action) {
    try {
      action.run();
    } catch (Throwable t) {
      return t;
    }
    throw new AssertionError("Expected action to throw, but it succeeded");
  }
}
