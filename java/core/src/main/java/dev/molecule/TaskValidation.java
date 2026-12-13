package dev.molecule;

import dev.molecule.ValidationMiddleware.*;
import java.time.*;
import java.util.*;

public final class TaskValidation {
  private final List<Issue> errors = new ArrayList<>();

  private TaskValidation() {}

  private void check() {
    if (!errors.isEmpty()) throw new Invalid(errors);
  }

  private void invalid(String key, String message, String code) {
    errors.add(new Issue(key, message, code));
  }

  private void wrong(String key, String expected, String got) {
    invalid(key, "Invalid input: expected " + expected + ", received " + got, "invalid_type");
  }

  private Map<?, ?> object(Object value, String key) {
    if (value instanceof Map<?, ?> map) return map;
    wrong(key, "object", ValidationMiddleware.type(value));
    return Map.of();
  }

  private String string(
      Map<?, ?> body, String key, String path, boolean required, boolean nullable) {
    if (!body.containsKey(key)) {
      if (required) wrong(path, "string", "undefined");
      return null;
    }
    var value = body.get(key);
    if (value == null && nullable) return null;
    if (!(value instanceof String text)) {
      wrong(path, "string", ValidationMiddleware.type(value));
      return null;
    }
    if ((key.equals("parent_id") || key.equals("id"))
        && !ValidationMiddleware.UUID.matcher(text).matches())
      invalid(path, "Invalid UUID", "invalid_format");
    if (key.equals("due_date") && !date(text)) invalid(path, "Invalid date", "custom");
    if (key.equals("title") && text.isEmpty())
      invalid(path, "Too small: expected string to have >=1 characters", "too_small");
    int max = key.equals("title") ? 1000 : key.equals("description") ? 10000 : Integer.MAX_VALUE;
    if (text.length() > max)
      invalid(path, "Too big: expected string to have <=" + max + " characters", "too_big");
    return text;
  }

  private static boolean date(String text) {
    try {
      if (text.matches("\\d{4}-\\d{2}-\\d{2}")) return LocalDate.parse(text).getYear() >= 100;
      return Math.abs(Instant.parse(text).toEpochMilli()) <= 8640000000000000L;
    } catch (DateTimeException | ArithmeticException e) {
      return false;
    }
  }

  private Number number(
      Map<?, ?> body, String key, String path, boolean coerce, Integer min, Integer max) {
    Object raw = body.get(key);
    if (coerce && raw instanceof String s)
      try {
        raw = s.isBlank() ? 0 : Double.parseDouble(s);
      } catch (NumberFormatException e) {
        wrong(path, "number", "NaN");
        return null;
      }
    if (!(raw instanceof Number n)) {
      wrong(path, "number", body.containsKey(key) ? ValidationMiddleware.type(raw) : "undefined");
      return null;
    }
    double d = n.doubleValue();
    if (!Double.isFinite(d)) {
      wrong(path, "number", Double.isNaN(d) ? "NaN" : "number");
      return null;
    }
    if (min != null && d != Math.rint(d)) {
      wrong(path, "int", "number");
      return null;
    }
    if (min != null && d < min)
      invalid(path, "Too small: expected number to be >=" + min, "too_small");
    if (max != null && d > max) invalid(path, "Too big: expected number to be <=" + max, "too_big");
    return n;
  }

  public static Map<String, Object> body(Object raw, boolean patch) {
    var v = new TaskValidation();
    var b = v.object(raw, "");
    v.check();
    var out = new LinkedHashMap<String, Object>();
    for (String key :
        List.of(
            "title",
            "description",
            "parent_id",
            "priority",
            "due_date",
            "due_time",
            "recurrence_rule",
            "position",
            "is_completed")) {
      if (!b.containsKey(key) && (patch || !key.equals("title"))) continue;
      switch (key) {
        case "is_completed" -> {
          if (patch) {
            if (b.get(key) instanceof Boolean flag) out.put(key, flag);
            else v.wrong(key, "boolean", ValidationMiddleware.type(b.get(key)));
          }
        }
        case "priority" -> out.put(key, v.number(b, key, key, false, 1, 4));
        case "position" -> out.put(key, v.number(b, key, key, false, null, null));
        default ->
            out.put(
                key,
                v.string(
                    b,
                    key,
                    key,
                    !patch && key.equals("title"),
                    !key.equals("title") && !key.equals("description")));
      }
    }
    v.check();
    return out;
  }

  public static List<Tasks.Position> reorder(Object raw) {
    var v = new TaskValidation();
    var b = v.object(raw, "");
    v.check();
    var result = new ArrayList<Tasks.Position>();
    if (b.get("tasks") instanceof List<?> list) {
      int i = 0;
      for (var item : list) {
        String prefix = "tasks." + i++;
        var map = v.object(item, prefix);
        if (!(item instanceof Map)) continue;
        var id = v.string(map, "id", prefix + ".id", true, false);
        var position = v.number(map, "position", prefix + ".position", false, null, null);
        if (id != null && position != null)
          result.add(new Tasks.Position(id, position.doubleValue()));
      }
      if (list.isEmpty())
        v.invalid("tasks", "Too small: expected array to have >=1 items", "too_small");
    } else
      v.wrong(
          "tasks",
          "array",
          b.containsKey("tasks") ? ValidationMiddleware.type(b.get("tasks")) : "undefined");
    v.check();
    return result;
  }

  public static Tasks.Query query(Map<String, String> params) {
    var v = new TaskValidation();
    var parent = v.string(params, "parent_id", "parent_id", false, true);
    Boolean completed = null;
    if (params.containsKey("completed")) {
      var value = params.get("completed").toLowerCase(Locale.ROOT);
      if (Set.of("true", "1", "yes", "on", "y", "enabled").contains(value)) completed = true;
      else if (Set.of("false", "0", "no", "off", "n", "disabled").contains(value))
        completed = false;
      else v.invalid("completed", "Invalid input", "invalid_union");
    }
    String date = v.string(params, "due_date", "due_date", false, false),
        filter = params.get("filter");
    if (filter != null && !Set.of("today", "upcoming").contains(filter))
      v.invalid(
          "filter", "Invalid option: expected one of \"today\"|\"upcoming\"", "invalid_value");
    var limit =
        params.containsKey("limit") ? v.number(params, "limit", "limit", true, 1, 500) : null;
    var offset =
        params.containsKey("offset") ? v.number(params, "offset", "offset", true, 0, null) : null;
    v.check();
    return new Tasks.Query(
        parent,
        false,
        completed,
        date,
        filter,
        limit == null ? null : limit.intValue(),
        offset == null ? null : offset.intValue());
  }
}
