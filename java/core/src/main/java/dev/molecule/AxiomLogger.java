package dev.molecule;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.*;
import java.util.*;

public final class AxiomLogger implements Logging.Logger, AutoCloseable {
  private static final ObjectMapper JSON = new ObjectMapper();
  private final Logging.Logger inner;
  private final AxiomIngester destination;
  private final Logging.Level threshold;
  private final boolean jsonFields;

  public AxiomLogger(
      AxiomIngester destination,
      Logging.Logger inner,
      Logging.Level threshold,
      boolean jsonFields) {
    this.destination = destination;
    this.inner = inner;
    this.threshold = Objects.requireNonNullElse(threshold, Logging.Level.info);
    this.jsonFields = jsonFields;
  }

  public record Parts(String message, Map<String, Object> fields) {}

  public static Parts splitLogArgs(Object... args) {
    var words = new StringJoiner(" ");
    var fields = new LinkedHashMap<String, Object>();
    var errors = new ArrayList<Throwable>();
    var extra = new ArrayList<>();
    for (var value : args) {
      if (value instanceof String || value instanceof Boolean || value instanceof Number)
        words.add(value.toString());
      else if (value instanceof Throwable t) errors.add(t);
      else if (value instanceof Map<?, ?> m) m.forEach((k, v) -> fields.put(String.valueOf(k), v));
      else extra.add(value);
    }
    if (errors.size() == 1) fields.put("error", errors.getFirst());
    else if (!errors.isEmpty()) fields.put("errors", errors);
    if (!extra.isEmpty()) fields.put("args", extra);
    if (words.length() == 0 && fields.get("error") instanceof Throwable error)
      words.add(error.getMessage());
    return new Parts(words.toString(), fields);
  }

  @Override
  public void log(Logging.Level level, Object... args) {
    if (level == Logging.Level.silent) return;
    if (inner != null) inner.log(level, args);
    if (!destination.enabled() || level.ordinal() < threshold.ordinal()) return;
    var parts = splitLogArgs(args);
    var event = new LinkedHashMap<String, Object>();
    event.put("kind", "log");
    event.put("level", level.name());
    event.put("message", parts.message());
    if (!parts.fields().isEmpty()) {
      if (jsonFields)
        try {
          event.put("fields", JSON.writeValueAsString(AxiomIngester.safeValue(parts.fields())));
        } catch (IOException ex) {
          event.put("fields", "{}");
        }
      else event.put("fields", parts.fields());
    }
    destination.ingest(event);
  }

  public void flush() {
    destination.flush();
  }

  @Override
  public void close() {
    destination.close();
  }
}
