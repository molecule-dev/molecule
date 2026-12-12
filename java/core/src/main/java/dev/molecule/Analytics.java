package dev.molecule;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.time.*;
import java.util.*;

public final class Analytics extends RequiredBond<Analytics.Sink> {
  public record User(String userId, String email, String name, Map<String, Object> traits) {}

  public record Event(
      String name,
      Map<String, Object> properties,
      Instant timestamp,
      String userId,
      String anonymousId) {}

  public record Page(
      String userId,
      String anonymousId,
      String name,
      String category,
      String url,
      String path,
      String referrer,
      Map<String, Object> properties) {}

  public interface Sink {
    void identify(User user) throws IOException;

    void track(Event event) throws IOException;

    void page(Page view) throws IOException;

    default void group(String id, Map<String, Object> traits) throws IOException {
      throw new UnsupportedOperationException("Analytics provider does not support group().");
    }

    default void reset() throws IOException {}

    default void flush() throws IOException {}
  }

  private static final ObjectMapper JSON = new ObjectMapper();
  private final Clock clock;
  private final LinkedHashMap<String, Long> tracked = new LinkedHashMap<>();

  public Analytics(BondRegistry registry) {
    this(registry, Clock.systemUTC());
  }

  public Analytics(BondRegistry registry, Clock clock) {
    super(
        registry,
        "analytics",
        Sink.class,
        "Analytics provider not configured. Call setProvider() first.",
        false);
    this.clock = clock;
  }

  public void identify(User user) throws IOException {
    getProvider().identify(user);
  }

  public void track(Event event) throws IOException {
    getProvider().track(event);
  }

  public void page(Page view) throws IOException {
    getProvider().page(view);
  }

  public void group(String id, Map<String, Object> traits) throws IOException {
    getProvider().group(id, traits);
  }

  public void reset() throws IOException {
    getProvider().reset();
  }

  public void flush() throws IOException {
    getProvider().flush();
  }

  public synchronized void resetBondFailureThrottleForTests() {
    tracked.clear();
  }

  private synchronized boolean emit(String key) {
    long now = clock.millis();
    Long previous = tracked.get(key);
    if (previous != null && now - previous < 30000) return false;
    if (tracked.size() >= 5000) {
      tracked.values().removeIf(t -> now - t >= 30000);
      while (tracked.size() >= 5000) tracked.pollFirstEntry();
    }
    tracked.put(key, now);
    return true;
  }

  private static String clip(String value) {
    return value.substring(0, Math.min(500, value.length()));
  }

  private static String message(Object error) {
    if (error == null) return null;
    if (error instanceof Throwable cause) return cause.getMessage();
    if (error instanceof String text) return text;
    try {
      return JSON.writeValueAsString(error);
    } catch (IOException | RuntimeException invalid) {
      return "[unserializable thrown value]";
    }
  }

  public void trackBondFailure(String bond, String operation, Object error, String detail) {
    try {
      if (!hasProvider()) return;
      String name =
          error instanceof Throwable cause
              ? cause.getClass().getSimpleName()
              : error instanceof Map<?, ?> m && m.get("name") instanceof String n && !n.isEmpty()
                  ? n
                  : error instanceof String s && !s.isEmpty() ? "string" : "unknown";
      if (!emit(bond + "|" + operation + "|" + name)) return;
      var props = new LinkedHashMap<String, Object>();
      props.put("bond", bond);
      props.put("operation", operation);
      props.put("errorName", name);
      var message = message(error);
      if (message != null && !message.isEmpty()) props.put("message", clip(message));
      if (detail != null && !detail.isEmpty()) props.put("detail", clip(detail));
      track(new Event("bond.failure", props, null, null, null));
    } catch (IOException | RuntimeException unavailable) {
      System.getLogger(Analytics.class.getName())
          .log(System.Logger.Level.DEBUG, "Bond failure reporting unavailable", unavailable);
    }
  }
}
