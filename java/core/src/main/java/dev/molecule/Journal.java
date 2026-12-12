package dev.molecule;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.*;
import dev.molecule.Database.*;
import java.io.*;
import java.sql.SQLException;
import java.time.*;
import java.time.temporal.ChronoUnit;
import java.util.*;

public final class Journal {
  public enum Mood {
    struggling,
    low,
    neutral,
    good,
    radiant;

    public int score() {
      return ordinal() + 1;
    }

    public static Mood levelByScore(Double value) {
      return values()[(int) Math.clamp(Math.round(value == null ? 3 : value), 1L, 5L) - 1];
    }

    public static double normalizeScore(Double value) {
      return value == null ? 0.5 : Math.clamp((value - 1) / 4, 0d, 1d);
    }
  }

  public record Entry(
      String id,
      String date,
      String title,
      String preview,
      String body,
      Mood mood,
      List<String> tags,
      @JsonProperty("word_count") int wordCount,
      @JsonProperty("ai_summary") String aiSummary,
      @JsonProperty("ai_themes") List<String> aiThemes,
      String prompt) {}

  public record ExportRecord(
      String id,
      String date,
      String title,
      Mood mood,
      List<String> tags,
      @JsonProperty("word_count") int wordCount,
      String body) {}

  public record Export(String contentType, String body) {}

  public record Input(
      Mood mood,
      String title,
      String body,
      List<String> tags,
      String promptId,
      Instant writtenAt) {}

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final String TABLE = "journal_entries", MOODS = "mood_entries";
  private final Database db;
  private final Encryption encryption;
  private final Clock clock;

  public Journal(BondRegistry registry, Clock clock) {
    db = new Database(registry);
    encryption = new Encryption(registry);
    this.clock = clock;
  }

  private static String iso(Instant time) {
    return JsonOutput.iso(time);
  }

  private static Where user(String id) {
    return new Where("user_id", "=", Objects.requireNonNull(id));
  }

  private Instant today() {
    return clock.instant().truncatedTo(ChronoUnit.DAYS);
  }

  private static List<String> array(Object raw) {
    if (raw == null) return List.of();
    try {
      var node = raw instanceof String s ? JSON.readTree(s) : JSON.valueToTree(raw);
      if (node.isArray()) return node.valueStream().map(JsonNode::asText).toList();
    } catch (IOException malformed) {
      return List.of();
    }
    return List.of();
  }

  private static int words(String body) {
    return (int) Arrays.stream(body.split("(?U)[\\s\\uFEFF]+")).filter(s -> !s.isEmpty()).count();
  }

  public String decryptIfNeeded(Map<String, Object> row) {
    var encrypted = (String) row.get("body_encrypted");
    if (encrypted == null || encrypted.isEmpty()) return Objects.toString(row.get("body"), "");
    if (!encryption.hasProvider()) return Objects.toString(row.get("body"), "");
    try {
      return encryption.decrypt(encrypted, (String) row.get("user_id"));
    } catch (RuntimeException ex) {
      if (row.get("body") != null) return Objects.toString(row.get("body"), "");
      throw ex;
    }
  }

  public Entry shapeEntry(Map<String, Object> row) throws SQLException {
    return shape(row);
  }

  private String decrypt(Map<String, Object> row) {
    return decryptIfNeeded(row);
  }

  private Entry shape(Map<String, Object> row) throws SQLException {
    var body = decrypt(row);
    var mood = Mood.neutral;
    if (row.get("mood_id") != null)
      mood =
          db.findOne(
                  MOODS,
                  List.of(
                      user((String) row.get("user_id")), new Where("id", "=", row.get("mood_id"))))
              .map(value -> Mood.levelByScore(((Number) value.get("score")).doubleValue()))
              .orElse(Mood.neutral);
    String preview = body.replaceAll("(?U)[\\s\\uFEFF]+", " ").strip();
    if (preview.length() > 200) preview = preview.substring(0, 197) + "…";
    return new Entry(
        (String) row.get("id"),
        (String) row.get("written_at"),
        Objects.toString(row.get("title"), ""),
        preview,
        body,
        mood,
        array(row.get("tags")),
        ((Number) row.get("word_count")).intValue(),
        (String) row.get("ai_summary"),
        array(row.get("ai_themes")),
        (String) row.get("prompt_id"));
  }

  public List<Entry> listEntriesForOwner(String owner, int limit) throws SQLException {
    var results = new ArrayList<Entry>();
    for (var row :
        db.findMany(
            TABLE,
            new Options(
                List.of(user(owner)),
                List.of(new OrderBy("written_at", "desc")),
                limit,
                null,
                null))) results.add(shape(row));
    return results;
  }

  private Optional<Map<String, Object>> find(String owner, String id) throws SQLException {
    return db.findOne(TABLE, List.of(user(owner), new Where("id", "=", id)));
  }

  public Optional<Entry> getEntryForOwner(String owner, String id) throws SQLException {
    var row = find(owner, id);
    return row.isEmpty() ? Optional.empty() : Optional.of(shape(row.get()));
  }

  private String saveMood(String owner, Mood mood, String moodId, String entryId)
      throws SQLException {
    if (entryId == null) {
      var start = today();
      var found =
          db.findMany(
              MOODS,
              new Options(
                  List.of(
                      user(owner),
                      new Where("recorded_at", ">=", iso(start)),
                      new Where("recorded_at", "<", iso(start.plus(1, ChronoUnit.DAYS)))),
                  List.of(new OrderBy("recorded_at", "desc")),
                  1,
                  null,
                  null));
      if (!found.isEmpty()) moodId = (String) found.getFirst().get("id");
    }
    var values = new LinkedHashMap<String, Object>();
    values.put("label", mood.name());
    values.put("score", mood.score());
    if (moodId != null) {
      db.updateMany(MOODS, List.of(user(owner), new Where("id", "=", moodId)), values);
      return moodId;
    }
    values.put("user_id", owner);
    values.put("recorded_at", iso(clock.instant()));
    values.put("created_at", iso(clock.instant()));
    values.put("activities", "[]");
    values.put("journal_entry_id", entryId);
    return (String) db.create(MOODS, values).data().get("id");
  }

  private void storeBody(Map<String, Object> row, String owner, String body) {
    row.put("word_count", words(body));
    boolean secure = encryption.hasProvider();
    row.put("body", secure ? null : body);
    row.put("body_encrypted", secure ? encryption.encrypt(body, owner) : null);
  }

  public Entry createEntryForOwner(String owner, Input input) throws Exception {
    return db.withTransaction(
        () -> {
          String moodId = input.mood() == null ? null : saveMood(owner, input.mood(), null, null);
          var fields = new LinkedHashMap<String, Object>();
          fields.put("user_id", owner);
          fields.put("title", input.title());
          fields.put("mood_id", moodId);
          fields.put("prompt_id", input.promptId());
          fields.put("activity_ids", "[]");
          fields.put(
              "tags", JSON.writeValueAsString(input.tags() == null ? List.of() : input.tags()));
          fields.put("is_private", true);
          fields.put(
              "written_at", iso(input.writtenAt() == null ? clock.instant() : input.writtenAt()));
          fields.put("created_at", iso(clock.instant()));
          storeBody(fields, owner, input.body());
          var created = db.create(TABLE, fields).data();
          String id = (String) created.get("id");
          if (moodId != null) db.updateById(MOODS, moodId, Map.of("journal_entry_id", id));
          return shape(created);
        });
  }

  public Optional<Entry> updateEntryForOwner(String owner, String id, Input input)
      throws Exception {
    return db.withTransaction(
        () -> {
          var existing = find(owner, id);
          if (existing.isEmpty()) return Optional.empty();
          var patch = new LinkedHashMap<String, Object>();
          patch.put("updated_at", iso(clock.instant()));
          if (input.title() != null) patch.put("title", input.title());
          if (input.body() != null) {
            if (existing.get().get("body_encrypted") != null && !encryption.hasProvider())
              throw new IllegalStateException("Encrypted journal requires an encryption provider");
            storeBody(patch, owner, input.body());
          }
          if (input.tags() != null) patch.put("tags", JSON.writeValueAsString(input.tags()));
          if (input.mood() != null)
            patch.put(
                "mood_id",
                saveMood(owner, input.mood(), (String) existing.get().get("mood_id"), id));
          return Optional.of(shape(db.updateById(TABLE, id, patch).data()));
        });
  }

  public boolean deleteEntryForOwner(String owner, String id) throws SQLException {
    return find(owner, id).isPresent() && db.deleteById(TABLE, id).affected() > 0;
  }

  public int computeStreak(String owner) throws SQLException {
    var today = today();
    var dates = new HashSet<String>();
    for (var row :
        db.findMany(
            TABLE,
            new Options(
                List.of(
                    user(owner),
                    new Where("written_at", ">=", iso(today.minus(364, ChronoUnit.DAYS))),
                    new Where("written_at", "<", iso(today.plus(1, ChronoUnit.DAYS)))),
                null,
                null,
                null,
                List.of("written_at"))))
      dates.add(row.get("written_at").toString().substring(0, 10));
    int days = 0;
    for (int i = 0; i < 365; i++)
      if (dates.contains(iso(today.minus(i, ChronoUnit.DAYS)).substring(0, 10))) days++;
      else if (i > 0) break;
    return days;
  }

  public List<ExportRecord> exportEntries(String owner, int max) throws SQLException {
    return listEntriesForOwner(owner, max).stream()
        .map(
            e ->
                new ExportRecord(
                    e.id(), e.date(), e.title(), e.mood(), e.tags(), e.wordCount(), e.body()))
        .toList();
  }

  private static String csv(String value) {
    return value.matches("(?s).*[\",\\r\\n].*") ? "\"" + value.replace("\"", "\"\"") + "\"" : value;
  }

  public Export formatExport(List<ExportRecord> records, String format) throws IOException {
    String stamp = iso(clock.instant());
    if (format.equals("json")) {
      var result = JSON.createObjectNode();
      result.put("exported_at", stamp);
      result.set("records", JSON.valueToTree(records));
      return new Export("application/json; charset=utf-8", JsonOutput.pretty(result, ""));
    }
    var lines = new ArrayList<String>();
    if (format.equals("csv")) {
      lines.add("id,date,title,mood,tags,word_count,body");
      for (var r : records)
        lines.add(
            String.join(
                ",",
                r.id(),
                r.date(),
                csv(r.title()),
                r.mood().name(),
                csv(String.join("|", r.tags())),
                Integer.toString(r.wordCount()),
                csv(r.body())));
      return new Export("text/csv; charset=utf-8", String.join("\n", lines));
    }
    lines.add("Journal export — " + stamp);
    lines.add("");
    for (var r : records) {
      lines.add("# " + r.date() + "  •  " + r.mood().name().toUpperCase(Locale.ROOT));
      if (!r.title().isEmpty()) lines.add("## " + r.title());
      lines.add("");
      lines.add(r.body());
      if (!r.tags().isEmpty()) lines.add("Tags: " + String.join(", ", r.tags()));
      lines.add("");
      lines.add("-----");
      lines.add("");
    }
    return new Export("text/plain; charset=utf-8", String.join("\n", lines));
  }
}
