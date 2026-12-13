package dev.molecule;

import java.util.*;

public final class ErrorTracking extends RequiredBond<ErrorTracking.Provider> {
  public enum Level {
    fatal,
    error,
    warning,
    info,
    debug
  }

  public record User(String id, String email, String username, String ipAddress) {}

  public record Request(String method, String url, Map<String, ?> headers, Map<String, ?> query) {}

  public record Context(Map<String, ?> tags, User user, Map<String, ?> extra, Request request) {}

  public interface Provider {
    String captureException(Object error, Context context);

    String captureMessage(String message, Level level, Context context);

    default void setUser(User user) {}

    default boolean flush(Long timeoutMs) {
      return true;
    }
  }

  private final BondRegistry registry;
  private final Logging.Logger logger;

  public ErrorTracking(BondRegistry registry) {
    super(
        registry,
        "error-tracking",
        Provider.class,
        "Error tracking provider not configured. Bond one first using bond('error-tracking', provider).",
        false);
    this.registry = registry;
    logger = registry.getLogger();
  }

  public Optional<Provider> getOptionalProvider() {
    return registry.get("error-tracking", Provider.class);
  }

  public String captureException(Object error, Context context) {
    try {
      return getOptionalProvider().map(p -> p.captureException(error, context)).orElse(null);
    } catch (RuntimeException e) {
      logger.warn(
          "error-tracking: captureException failed — the report was not delivered",
          Map.of("error", e));
      return null;
    }
  }

  public String captureMessage(String message, Level level, Context context) {
    try {
      return getOptionalProvider().map(p -> p.captureMessage(message, level, context)).orElse(null);
    } catch (RuntimeException e) {
      logger.warn(
          "error-tracking: captureMessage failed — the report was not delivered",
          Map.of("error", e));
      return null;
    }
  }

  public void setUser(User user) {
    try {
      getOptionalProvider().ifPresent(p -> p.setUser(user));
    } catch (RuntimeException e) {
      logger.warn(
          "error-tracking: setUser failed — user scoping was not applied", Map.of("error", e));
    }
  }

  public boolean flush(Long timeoutMs) {
    try {
      return getOptionalProvider().map(p -> p.flush(timeoutMs)).orElse(true);
    } catch (RuntimeException e) {
      logger.warn(
          "error-tracking: flush failed — buffered reports may be lost", Map.of("error", e));
      return false;
    }
  }

  public static final class Console implements Provider {
    private final Logging.Logger logger;
    private volatile User current;

    public Console(BondRegistry registry) {
      logger = registry.getLogger();
    }

    public void setUser(User user) {
      current = user;
    }

    private Map<String, Object> fields(Context context) {
      var fields = new LinkedHashMap<String, Object>();
      var user = current;
      if (context != null) {
        if (context.tags() != null) fields.put("tags", context.tags());
        if (context.user() != null) user = context.user();
        if (context.extra() != null) fields.put("extra", context.extra());
        if (context.request() != null) fields.put("request", context.request());
      }
      if (user != null) fields.put("user", user);
      return fields;
    }

    public String captureException(Object error, Context context) {
      var id = UUID.randomUUID().toString();
      var data = fields(context);
      data.put("eventId", id);
      data.put("error", error);
      logger.error("error-tracking: exception captured", data);
      return id;
    }

    public String captureMessage(String message, Level level, Context context) {
      if (level == null) level = Level.info;
      var id = UUID.randomUUID().toString();
      var data = fields(context);
      data.put("eventId", id);
      data.put("message", message);
      data.put("level", level);
      logger.log(
          switch (level) {
            case fatal, error -> Logging.Level.error;
            case warning -> Logging.Level.warn;
            case info -> Logging.Level.info;
            case debug -> Logging.Level.debug;
          },
          "error-tracking: message captured",
          data);
      return id;
    }
  }
}
