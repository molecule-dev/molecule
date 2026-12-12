package dev.molecule;

import java.util.Optional;

public final class Activity {
  public enum Type {
    email,
    sms,
    push,
    webhook,
    channel
  }

  public enum Status {
    captured,
    sent,
    delivered,
    failed
  }

  public record Event(
      String id,
      Type type,
      Status status,
      String recipient,
      String summary,
      Object payload,
      Object result,
      String timestamp) {}

  public interface Sink {
    void record(Event event) throws Exception;
  }

  public interface Warning {
    void warn(String message, String eventId, Type eventType, Exception error);
  }

  private static final String KEY = "activity-sink";
  private final BondRegistry registry;
  private final Warning logger;

  public Activity(BondRegistry registry, Warning logger) {
    this.registry = registry;
    this.logger = logger;
  }

  public Activity(BondRegistry registry) {
    this(
        registry,
        (message, id, type, error) ->
            System.getLogger(Activity.class.getName())
                .log(
                    System.Logger.Level.WARNING,
                    message + " eventId=" + id + " eventType=" + type,
                    error));
  }

  public void setSink(Sink sink) {
    registry.bond(KEY, sink);
  }

  public Optional<Sink> getSink() {
    return registry.get(KEY, Sink.class);
  }

  public boolean hasSink() {
    return getSink().isPresent();
  }

  public void record(Event event) {
    getSink()
        .ifPresent(
            sink -> {
              try {
                sink.record(event);
              } catch (Exception error) {
                if (error instanceof InterruptedException) Thread.currentThread().interrupt();
                logger.warn(
                    "Activity sink failed to record event; continuing (best-effort)",
                    event.id(),
                    event.type(),
                    error);
              }
            });
  }
}
