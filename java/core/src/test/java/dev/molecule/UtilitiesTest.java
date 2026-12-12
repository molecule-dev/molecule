package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.nio.file.Path;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;

class UtilitiesTest {
  private static JsonNode reference;

  @BeforeAll
  static void publishedPackages(@TempDir Path temp) throws Exception {
    var output = temp.resolve("utilities.json").toFile();
    var process =
        new ProcessBuilder("node", "../reference/utilities.mjs")
            .redirectOutput(output)
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    assertTrue(process.waitFor(30, TimeUnit.SECONDS));
    assertEquals(0, process.exitValue());
    reference = new ObjectMapper().readTree(output);
  }

  @Test
  void reviewSchedules() {
    var reviews = reference.required("reviews");
    assertEquals(3, reviews.size());
    for (var sequence : reviews) {
      var states = sequence.required("steps");
      var state = SpacedRepetition.initialSm2State(Instant.parse("2026-03-08T08:30:00Z"));
      assertEquals(sequence.required("grades").size() + 1, states.size());
      for (int i = 0; i < states.size(); i++) {
        if (i > 0)
          state =
              SpacedRepetition.reviewSm2(
                  state, sequence.get("grades").get(i - 1).intValue(), state.nextReview());
        var step = states.get(i);
        assertEquals(step.required("ease_factor").asDouble(), state.easeFactor());
        assertEquals(step.required("interval_days").asLong(), state.intervalDays());
        assertEquals(step.required("repetitions").intValue(), state.repetitions());
        assertEquals(step.required("lapses").intValue(), state.lapses());
        assertEquals(Instant.parse(step.required("next_review").textValue()), state.nextReview());
      }
    }
  }

  @Test
  void rankAlgorithms() {
    for (var row : reference.required("dates")) {
      var input = row.required("value").textValue();
      if (row.has("error"))
        assertEquals(
            row.get("error").asText(),
            assertThrows(IllegalArgumentException.class, () -> RankScore.toEpochMs(input))
                .getMessage());
      else assertEquals(row.required("ms").asDouble(), RankScore.toEpochMs(input));
    }
    var referenceTime = Date.from(Instant.parse("2026-03-08T08:30:00Z"));
    assertEquals(
        reference.required("epoch").asDouble(), new RankScore.Context(referenceTime).now());
    for (var row : reference.required("helpers")) {
      var value = row.required("value").asDouble();
      assertEquals(row.required("sign").asInt(), RankScore.sign(value));
      assertEquals(
          row.required("hours").asDouble(), RankScore.hoursBetween(value, referenceTime.getTime()));
    }
    assertEquals(
        reference.required("unknown").asText(),
        assertThrows(
                IllegalArgumentException.class,
                () ->
                    RankScore.rankScore(
                        "unknown",
                        new RankScore.Item(0, 1, "2026-03-08"),
                        new RankScore.Context(referenceTime)))
            .getMessage());
    var ranks = reference.required("ranks");
    assertEquals(432, ranks.size());
    for (var row : ranks) {
      var item = row.get("item");
      var data =
          new RankScore.Item(
              item.get("ups").doubleValue(),
              item.get("downs").doubleValue(),
              RankScore.toEpochMs(item.get("createdAt").longValue()));
      var ctx = row.get("ctx");
      var now = RankScore.toEpochMs(ctx.get("now").textValue());
      var context =
          ctx.has("gravity")
              ? new RankScore.Context(now, ctx.get("gravity").doubleValue())
              : new RankScore.Context(now);
      var expected = row.required("result").doubleValue();
      assertEquals(
          expected,
          RankScore.rankScore(row.get("algorithm").textValue(), data, context),
          Math.ulp(expected) * 2);
    }
    assertThrows(IllegalArgumentException.class, () -> RankScore.toEpochMs("invalid"));
    assertThrows(IllegalArgumentException.class, () -> RankScore.rankScore("unknown", null, null));
  }

  @Test
  void slugCandidates() {
    var slugs = reference.required("slugs");
    assertEquals(180, slugs.size());
    for (var row : slugs) {
      var options =
          new Slugs.Options(
              row.get("separator").textValue(), row.get("maxLength").intValue(), 20, false, "item");
      var text = row.get("text").textValue();
      assertEquals(row.get("result").textValue(), Slugs.slugify(text, options));
      var attempts = new ArrayList<String>();
      assertEquals(
          row.get("unique").textValue(),
          Slugs.uniqueSlug(
              text,
              candidate -> {
                attempts.add(candidate);
                return attempts.size() < 3;
              },
              options));
      assertEquals(row.get("attempts"), new ObjectMapper().valueToTree(attempts));
    }
    for (int i = 0; i < 2; i++) {
      assertEquals(
          reference.get("table").get(i).textValue(),
          Slugs.uniqueSlugInTable(
              "posts",
              "slug",
              "Hello",
              new Slugs.Options(),
              i == 0 ? "one" : "two",
              (table, column, value) -> {
                assertEquals("posts", table);
                assertEquals("slug", column);
                return value.equals("hello") ? Optional.of("one") : Optional.empty();
              }));
    }
    var calls = new AtomicInteger();
    var options = new Slugs.Options("_", 80, 20, true, "fallback");
    assertThrows(
        IllegalStateException.class,
        () ->
            Slugs.uniqueSlug(
                "!!!",
                candidate -> {
                  assertTrue(
                      candidate.matches(
                          calls.incrementAndGet() <= 5
                              ? "fallback_[a-z0-9]{6}"
                              : "fallback_[a-z0-9]{12}"));
                  return true;
                },
                options));
    assertEquals(15, calls.get());
  }

  @Test
  void publishedValidation() {
    var v = reference.required("validation");
    var rows = v.required("validators");
    assertEquals(270, rows.size());
    for (var row : rows) {
      var x = row.required("value").asText();
      assertEquals(row.required("uuid").booleanValue(), Validation.isUuid(x), x);
      assertEquals(row.required("loose").booleanValue(), Validation.isEmail(x), x);
      assertEquals(row.required("strict").booleanValue(), Validation.isEmail(x, true), x);
    }
    var error =
        new Validation.ValidationException(
            List.of(
                new Validation.Issue(List.of("names", "0"), "required"),
                new Validation.Issue(List.of("age"), "too young")));
    record Form(List<String> names, int age) {}
    Validation.Schema<String> schema =
        data -> {
          var form = (Form) data;
          if (form.names().getFirst().isEmpty() && form.age() < 18) throw error;
          return form.names().getFirst();
        };
    var good = new Form(List.of("Ada"), 23);
    var bad = new Form(List.of(""), 13);
    assertEquals(v.required("parsed").asText(), Validation.validate(schema, good));
    assertEquals(v.required("props").asText(), Validation.getValidProps("User", schema, good));
    assertEquals(v.required("safe").booleanValue(), Validation.safeParse(schema, bad).success());
    assertSame(error, Validation.safeParse(schema, bad).error());
    assertSame(
        error,
        assertThrows(Validation.ValidationException.class, () -> Validation.validate(schema, bad)));
    assertEquals(
        v.required("message").textValue(),
        assertThrows(
                IllegalArgumentException.class, () -> Validation.getValidProps("User", schema, bad))
            .getMessage());
  }
}
