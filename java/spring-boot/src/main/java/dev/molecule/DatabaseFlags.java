package dev.molecule;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.molecule.FeatureFlags.*;
import java.time.*;
import java.util.*;
import javax.sql.DataSource;
import org.springframework.jdbc.core.*;

public final class DatabaseFlags implements FeatureFlags.Provider {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final Object MISSING = new Object();
  private final JdbcTemplate db;
  private final String table;
  private static final RowMapper<Flag> MAPPER =
      (row, index) -> {
        var rules = row.getString("rules");
        try {
          return new Flag(
              row.getString("name"),
              row.getBoolean("enabled"),
              row.getString("description"),
              rules == null ? null : JSON.readValue(rules, new TypeReference<List<Rule>>() {}),
              row.getObject("percentage") == null ? null : row.getDouble("percentage"),
              Instant.parse(row.getString("created_at")),
              Instant.parse(row.getString("updated_at")));
        } catch (JsonProcessingException invalid) {
          throw new java.sql.SQLException("Invalid feature flag rules", invalid);
        }
      };

  public DatabaseFlags(DataSource source) {
    this(source, "feature_flags");
  }

  public DatabaseFlags(DataSource source, String table) {
    if (!table.matches("[a-zA-Z_][a-zA-Z0-9_]*"))
      throw new IllegalArgumentException("Invalid feature flag table name");
    db = new JdbcTemplate(source);
    this.table = table;
    db.execute(
        "CREATE TABLE IF NOT EXISTS "
            + table
            + " (id VARCHAR(36) PRIMARY KEY,name VARCHAR(255) UNIQUE NOT NULL,enabled BOOLEAN NOT NULL,description TEXT,rules TEXT,percentage DOUBLE PRECISION,created_at TEXT NOT NULL,updated_at TEXT NOT NULL)");
  }

  private static boolean same(Object a, Object b) {
    if (a instanceof Number left && b instanceof Number right)
      return left.doubleValue() == right.doubleValue();
    if (a instanceof String || a instanceof Boolean) return a.equals(b);
    return a == b;
  }

  private static boolean matches(Rule rule, Context context) {
    var actual =
        context.attributes() == null
            ? MISSING
            : context.attributes().getOrDefault(rule.attribute(), MISSING);
    Object value = rule.value();
    return switch (rule.operator()) {
      case eq -> same(actual, value);
      case neq -> !same(actual, value);
      case in, notIn ->
          value instanceof List<?> values
              && (values.stream().anyMatch(x -> same(actual, x))
                  == (rule.operator() == Operator.in));
      case gt ->
          actual instanceof Number left
              && value instanceof Number right
              && left.doubleValue() > right.doubleValue();
      case lt ->
          actual instanceof Number left
              && value instanceof Number right
              && left.doubleValue() < right.doubleValue();
    };
  }

  private static boolean evaluate(Flag flag, Context context) {
    if (!flag.enabled()) return false;
    if (context == null) return true;
    if (flag.rules() != null && !flag.rules().stream().allMatch(rule -> matches(rule, context)))
      return false;
    if (flag.percentage() == null || context.userId() == null || context.userId().isEmpty())
      return true;
    long hash = (context.userId() + ":" + flag.name()).hashCode();
    return Math.abs(hash) % 100 < flag.percentage();
  }

  public boolean isEnabled(String name, Context context) {
    return getFlag(name).map(flag -> evaluate(flag, context)).orElse(false);
  }

  public Optional<Flag> getFlag(String name) {
    return db.query("SELECT * FROM " + table + " WHERE name=?", MAPPER, name).stream().findFirst();
  }

  public Flag setFlag(Update flag) {
    String now = Instant.now().truncatedTo(java.time.temporal.ChronoUnit.MILLIS).toString();
    String rules;
    try {
      rules = flag.rules() == null ? null : JSON.writeValueAsString(flag.rules());
    } catch (JsonProcessingException error) {
      throw new IllegalArgumentException(error);
    }
    db.update(
        "INSERT INTO "
            + table
            + " (id,name,enabled,description,rules,percentage,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET enabled=excluded.enabled,description=excluded.description,rules=excluded.rules,percentage=excluded.percentage,updated_at=excluded.updated_at",
        UUID.randomUUID().toString(),
        flag.name(),
        flag.enabled(),
        flag.description(),
        rules,
        flag.percentage(),
        now,
        now);
    return getFlag(flag.name()).orElseThrow();
  }

  public List<Flag> getAllFlags() {
    return db.query("SELECT * FROM " + table + " ORDER BY name ASC", MAPPER);
  }

  public void deleteFlag(String name) {
    if (db.update("DELETE FROM " + table + " WHERE name=?", name) == 0)
      throw new IllegalStateException("Feature flag not found: " + name);
  }

  public Map<String, Boolean> evaluateForUser(String id, List<String> names) {
    var context = new Context(id, null);
    var result = new LinkedHashMap<String, Boolean>();
    for (var flag : getAllFlags())
      if (names == null || names.isEmpty() || names.contains(flag.name()))
        result.put(flag.name(), evaluate(flag, context));
    return result;
  }
}
