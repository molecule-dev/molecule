package dev.molecule;

import dev.molecule.Database.*;
import java.sql.SQLException;
import java.time.*;
import java.util.*;

final class ResourceFields {
  private ResourceFields() {}

  static Map<?, ?> object(Object input) {
    if (input instanceof Map<?, ?> map) return map;
    throw new IllegalArgumentException(
        ": Invalid input: expected object, received " + ValidationMiddleware.type(input));
  }

  static void check(List<String> issues) {
    if (!issues.isEmpty()) throw new IllegalArgumentException(String.join(", ", issues));
  }

  static Map<String, Object> row(List<Where> where, Clock clock) {
    var row = new LinkedHashMap<String, Object>();
    String now =
        new java.time.format.DateTimeFormatterBuilder()
            .appendInstant(3)
            .toFormatter()
            .format(clock.instant());
    where.forEach(w -> row.put(w.field(), w.value()));
    row.put("createdAt", now);
    row.put("updatedAt", now);
    return row;
  }

  static Map<String, Object> add(
      Database db, String table, List<Where> where, Map<String, Object> fields)
      throws SQLException {
    var existing = db.findOne(table, where);
    if (existing.isPresent()) return existing.get();
    try {
      return db.create(table, fields).data();
    } catch (SQLException conflict) {
      if (db.getActiveTransaction().isPresent()
          || !("23505".equals(conflict.getSQLState())
              || conflict.getErrorCode() == 19
              || conflict.getErrorCode() == 1062)) throw conflict;
      return db.findOne(table, where).orElseThrow(() -> conflict);
    }
  }

  private static String trim(String s) {
    return s.replaceAll("^[\\p{Z}\\t-\\r\\uFEFF]+|[\\p{Z}\\t-\\r\\uFEFF]+$", "");
  }

  static String string(Map<?, ?> body, String name, int max, List<String> issues, boolean strip) {
    Object value = body.get(name);
    if (!(value instanceof String text)) {
      issues.add(
          name
              + ": Invalid input: expected string, received "
              + (body.containsKey(name) ? ValidationMiddleware.type(value) : "undefined"));
      if (max > 0 && value instanceof List<?> list) {
        if (list.isEmpty()) issues.add(name + ": Too small: expected array to have >=1 items");
        if (list.size() > max)
          issues.add(name + ": Too big: expected array to have <=" + max + " items");
      }
      if (max > 0
          && value instanceof Map<?, ?> object
          && object.get("length") instanceof Number size) {
        if (size.doubleValue() < 1) issues.add(name + ": Too small: expected unknown to be >=1");
        if (size.doubleValue() > max)
          issues.add(name + ": Too big: expected unknown to be <=" + max);
      }
      return null;
    }
    if (max == 0) {
      if (!ValidationMiddleware.UUID.matcher(text).matches()) issues.add(name + ": Invalid UUID");
      return text;
    }
    var s = strip ? trim(text) : text;
    if (s.isEmpty()) issues.add(name + ": Too small: expected string to have >=1 characters");
    if (s.length() > max)
      issues.add(name + ": Too big: expected string to have <=" + max + " characters");
    return s;
  }
}
