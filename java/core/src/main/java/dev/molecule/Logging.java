package dev.molecule;

import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Supplier;

/** Level filtering applies to the core logger. A registered bond can also filter independently. */
public final class Logging {
  public enum Level {
    trace,
    debug,
    info,
    warn,
    error,
    silent;

    public static Level parse(String value) {
      if (value != null)
        for (var level : values()) if (level.name().equalsIgnoreCase(value)) return level;
      return info;
    }
  }

  @FunctionalInterface
  public interface Logger {
    void log(Level level, Object... args);

    default void trace(Object... args) {
      log(Level.trace, args);
    }

    default void debug(Object... args) {
      log(Level.debug, args);
    }

    default void info(Object... args) {
      log(Level.info, args);
    }

    default void warn(Object... args) {
      log(Level.warn, args);
    }

    default void error(Object... args) {
      log(Level.error, args);
    }
  }

  public static Logger consoleLogger() {
    return CONSOLE;
  }

  public static final Logger CONSOLE =
      (level, args) -> {
        if (level == Level.silent) return;
        var stream =
            level.ordinal() >= Level.warn.ordinal() || level == Level.trace
                ? System.err
                : System.out;
        stream.println(String.join(" ", Arrays.stream(args).map(String::valueOf).toList()));
        if (level == Level.trace) new Throwable("Trace").printStackTrace(stream);
      };
  private final BondRegistry registry;
  private final Logger fallback;
  private volatile Level current;

  public Logging(BondRegistry registry) {
    this(registry, System.getenv("LOG_LEVEL"), CONSOLE::log);
  }

  public Logging(BondRegistry registry, String level, Logger fallback) {
    this.registry = registry;
    this.fallback = fallback;
    current = Level.parse(level);
  }

  public Level getLevel() {
    return current;
  }

  public void setLevel(Level level) {
    current = Objects.requireNonNull(level);
  }

  public void resetLogger() {
    registry.bond("logger", fallback);
  }

  public boolean hasLogger() {
    return registry.get("logger", Logger.class).orElse(fallback) != fallback;
  }

  public void setLogger(Logger target) {
    registry.bond("logger", target);
  }

  public Logger logger() {
    return filtered(
        () -> current,
        (level, args) -> registry.get("logger", Logger.class).orElse(fallback).log(level, args));
  }

  private static Logger filtered(Supplier<Level> minimum, Logger sink) {
    return (level, args) -> {
      if (level != Level.silent && level.compareTo(minimum.get()) >= 0) sink.log(level, args);
    };
  }

  public static final class LogLevel {
    private final Map<String, Level> levels = new ConcurrentHashMap<>();
    private final Logger sink;

    public LogLevel() {
      this(CONSOLE);
    }

    public LogLevel(Logger sink) {
      this.sink = sink;
      setLevel(Level.trace);
    }

    public Level getLevel() {
      return levels.get("molecule");
    }

    public void setLevel(Level level) {
      levels.put("molecule", level);
    }

    public Logger provider() {
      return filtered(this::getLevel, sink);
    }

    public Logger createLogger(String name, Level level) {
      String category = name == null ? "molecule" : name;
      levels.put(category, level == null ? Level.trace : level);
      return filtered(() -> levels.get(category), sink);
    }
  }
}
