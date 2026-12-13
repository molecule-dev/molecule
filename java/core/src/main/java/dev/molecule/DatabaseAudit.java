package dev.molecule;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import dev.molecule.Audit.*;
import dev.molecule.Database.*;
import java.io.*;
import java.sql.SQLException;
import java.time.*;
import java.time.format.*;
import java.util.*;

public final class DatabaseAudit implements Audit.Provider {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final DateTimeFormatter TIME =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private static final List<OrderBy> ORDER =
      List.of(new OrderBy("timestamp", "desc"), new OrderBy("id", "desc"));
  private final Store db;
  private final String table;

  public DatabaseAudit(Store db) {
    this(db, "audit_log");
  }

  public DatabaseAudit(Store db, String table) {
    if (!table.matches("[a-zA-Z_][a-zA-Z_0-9]*"))
      throw new IllegalArgumentException("Invalid audit table");
    this.db = db;
    this.table = table;
  }

  @Override
  public void log(Entry entry) throws IOException {
    var row = new LinkedHashMap<String, Object>();
    row.put("id", UUID.randomUUID().toString());
    row.put("actor", entry.actor());
    row.put("action", entry.action());
    row.put("resource", entry.resource());
    row.put("resource_id", entry.resourceId());
    row.put("details", entry.details() == null ? null : JSON.writeValueAsString(entry.details()));
    row.put("ip", entry.ip());
    row.put("user_agent", entry.userAgent());
    row.put("timestamp", TIME.format(Instant.now()));
    try {
      db.create(table, row);
    } catch (SQLException e) {
      throw new IOException(e);
    }
  }

  private static void match(List<Where> where, String field, String value) {
    if (value != null && !value.isEmpty()) where.add(new Where(field, "=", value));
  }

  private static List<Where> filter(Query q) {
    var where = new ArrayList<Where>();
    match(where, "actor", q.actor());
    match(where, "action", q.action());
    match(where, "resource", q.resource());
    match(where, "resource_id", q.resourceId());
    if (q.startDate() != null) where.add(new Where("timestamp", ">=", TIME.format(q.startDate())));
    if (q.endDate() != null) where.add(new Where("timestamp", "<=", TIME.format(q.endDate())));
    return where;
  }

  private List<Event> read(List<Where> where, Integer limit, Integer offset) throws IOException {
    var events = new ArrayList<Event>();
    try {
      for (var r : db.findMany(table, new Options(where, ORDER, limit, offset, null))) {
        String details = (String) r.get("details");
        events.add(
            new Event(
                (String) r.get("id"),
                (String) r.get("actor"),
                (String) r.get("action"),
                (String) r.get("resource"),
                (String) r.get("resource_id"),
                details == null
                    ? null
                    : JSON.readValue(details, new TypeReference<Map<String, Object>>() {}),
                (String) r.get("ip"),
                (String) r.get("user_agent"),
                TIME.format(Instant.parse((String) r.get("timestamp")))));
      }
      return events;
    } catch (SQLException e) {
      throw new IOException(e);
    }
  }

  @Override
  public Page query(Query q) throws IOException {
    var where = filter(q);
    int page = Objects.requireNonNullElse(q.page(), 1),
        perPage = Objects.requireNonNullElse(q.perPage(), 20);
    var rows = read(where, perPage, Math.multiplyExact(page - 1, perPage));
    try {
      int total = Math.toIntExact(db.count(table, where));
      return new Page(
          rows, total, page, perPage, perPage == 0 ? null : Math.ceilDiv(total, perPage));
    } catch (SQLException e) {
      throw new IOException(e);
    }
  }

  @Override
  public byte[] export(Query q, Format format) throws IOException {
    return AuditExport.encode(read(filter(q), null, null), format, true);
  }
}
