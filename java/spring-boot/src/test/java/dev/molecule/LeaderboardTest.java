package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Leaderboard.*;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class LeaderboardTest {
  @TempDir java.nio.file.Path temp;
  private static final ObjectMapper JSON = new ObjectMapper();

  private static Integer number(JsonNode node, String key) {
    return node.has(key) ? node.get(key).asInt() : null;
  }

  private static Options options(JsonNode o) {
    var w = o.get("window");
    Window window =
        w.isTextual()
            ? Leaderboard.Period.valueOf(w.asText().toUpperCase(Locale.ROOT).replace('-', '_'))
            : new CustomWindow(
                Instant.parse(w.get("start").asText()), Instant.parse(w.get("end").asText()));
    return new Options(
        o.get("metric").asText(),
        window,
        o.path("scopeKey").asText(null),
        TieBreak.valueOf(o.get("tieBreak").asText().toUpperCase(Locale.ROOT)),
        number(o, "limit"),
        number(o, "offset"),
        Instant.parse(o.get("now").asText()));
  }

  private static void compare(JsonNode expected, List<Entry> actual) {
    assertEquals(expected.size(), actual.size());
    for (int i = 0; i < actual.size(); i++) {
      var row = expected.get(i);
      var item = actual.get(i);
      assertEquals(row.get("user_id").asText(), item.userId());
      assertEquals(row.get("score").asDouble(), item.score());
      assertEquals(row.get("rank").asInt(), item.rank());
      assertEquals(row.has("tied") ? row.get("tied").asBoolean() : null, item.tied());
    }
  }

  @Test
  void publishedLeaderboard() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/leaderboard.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = JSON.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var env = new org.springframework.core.env.StandardEnvironment();
    env.getPropertySources()
        .addFirst(
            new org.springframework.core.env.MapPropertySource(
                "test",
                Map.of(
                    "molecule.database",
                    "sqlite",
                    "SQLITE_PATH",
                    temp.resolve("board.db").toString())));
    var jdbc = new JdbcResourceStore(new ResourceConfiguration().database(env));
    jdbc.installLeaderboard();
    var registry = new BondRegistry();
    var db = new Database(registry);
    db.setPool(jdbc);
    db.setStore(jdbc);
    var api = new Leaderboard(registry);
    var events = new ArrayList<Event>();
    for (var e : data.get("events")) {
      var event =
          new Event(
              e.get("user_id").asText(),
              e.get("value").asDouble(),
              Instant.parse(e.get("when").asText()),
              e.path("scopeKey").asText(null));
      events.add(event);
      api.recordMetric(event.userId(), "points", event.value(), event.when(), event.scopeKey());
    }
    assertEquals(180, events.size());
    assertEquals(720, data.get("cases").size());
    for (var c : data.get("cases")) {
      var o = options(c.get("options"));
      var w = Leaderboard.resolveWindow(o.window(), o.now());
      var expected = c.get("resolved");
      if (w.start() == null) {
        assertTrue(expected.get("start").isNull());
        assertTrue(expected.get("end").isNull());
      } else {
        assertEquals(Instant.parse(expected.get("start").asText()), w.start());
        assertEquals(Instant.parse(expected.get("end").asText()), w.end());
        assertTrue(Leaderboard.isInWindow(w.start(), w));
        assertFalse(Leaderboard.isInWindow(w.end(), w));
      }
      compare(
          c.get("rows"),
          api.computeLeaderboard(
              events,
              o,
              Aggregation.valueOf(c.get("aggregation").asText().toUpperCase(Locale.ROOT))));
    }
    assertEquals(10, data.get("storage").size());
    for (var c : data.get("storage")) {
      var o = options(c.get("options"));
      compare(c.get("selected"), api.getLeaderboard(o, null));
      compare(c.get("ranked"), api.rollupLeaderboard(o, null));
      compare(c.get("ranked"), api.rollupLeaderboard(o, null));
    }
    var all =
        db.query(
                "SELECT metric,window_kind,window_start,window_end,scope_key,user_id,score,rank FROM molecule_leaderboard_rollups ORDER BY window_kind,scope_key,user_id",
                List.of())
            .rows();
    assertFalse(all.isEmpty());
    assertEquals(data.get("rollups").size(), all.size());
    for (int i = 0; i < all.size(); i++) {
      var expected = data.get("rollups").get(i);
      var actual = JSON.<JsonNode>valueToTree(all.get(i));
      assertEquals(expected.size(), actual.size());
      for (var pair : expected.properties()) {
        if (pair.getValue().isNumber())
          assertEquals(pair.getValue().asDouble(), actual.get(pair.getKey()).asDouble());
        else assertEquals(pair.getValue(), actual.get(pair.getKey()));
      }
    }
    api.deleteEvents("points", "group");
    assertEquals(data.get("remaining").asLong(), db.count("leaderboard_events", null));
    api.deleteEvents("points", null);
    assertEquals(data.get("after").asLong(), db.count("leaderboard_events", null));
    assertThrows(
        IllegalArgumentException.class,
        () -> api.recordMetric("alice", "points", Double.NaN, null, null));
    assertThrows(
        IllegalArgumentException.class,
        () ->
            Leaderboard.resolveWindow(
                new CustomWindow(Instant.EPOCH, Instant.EPOCH), Instant.now()));
  }
}
