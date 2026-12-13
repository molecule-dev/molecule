package dev.molecule;

import dev.molecule.ValidationMiddleware.*;
import java.time.*;
import java.util.*;

public final class JournalValidation {
  private JournalValidation() {}

  private static void wrong(List<Issue> errors, String key, String expected, Object value) {
    errors.add(
        new Issue(
            key,
            "Invalid input: expected "
                + expected
                + ", received "
                + ValidationMiddleware.type(value),
            "invalid_type"));
  }

  private static String string(List<Issue> errors, String path, Object input, int min, int max) {
    if (!(input instanceof String s)) {
      wrong(errors, path, "string", input);
      return null;
    }
    if (s.length() < min)
      errors.add(
          new Issue(
              path, "Too small: expected string to have >=" + min + " characters", "too_small"));
    if (s.length() > max)
      errors.add(
          new Issue(path, "Too big: expected string to have <=" + max + " characters", "too_big"));
    return s;
  }

  public static Journal.Input parse(Object body, boolean patch) {
    var errors = new ArrayList<Issue>();
    if (!(body instanceof Map<?, ?> b)) {
      wrong(errors, "", "object", body);
      throw new Invalid(errors);
    }
    Journal.Mood mood = null;
    if (b.containsKey("mood")) {
      try {
        mood = Journal.Mood.valueOf(Objects.toString(b.get("mood"), ""));
      } catch (IllegalArgumentException ex) {
        errors.add(
            new Issue(
                "mood",
                "Invalid option: expected one of \"radiant\"|\"good\"|\"neutral\"|\"low\"|\"struggling\"",
                "invalid_value"));
      }
    }
    String title = b.containsKey("title") ? string(errors, "title", b.get("title"), 0, 240) : null;
    String text = b.containsKey("body") ? string(errors, "body", b.get("body"), 1, 50000) : null;
    if (!patch && !b.containsKey("body"))
      errors.add(
          new Issue("body", "Invalid input: expected string, received undefined", "invalid_type"));
    List<String> tags = null;
    if (b.containsKey("tags")) {
      if (b.get("tags") instanceof List<?> list) {
        tags = new ArrayList<>();
        int i = 0;
        for (var item : list) tags.add(string(errors, "tags." + i++, item, 1, 64));
        if (tags.size() > 50)
          errors.add(new Issue("tags", "Too big: expected array to have <=50 items", "too_big"));
      } else wrong(errors, "tags", "array", b.get("tags"));
    }
    var prompt =
        b.containsKey("prompt_id")
            ? string(errors, "prompt_id", b.get("prompt_id"), 0, Integer.MAX_VALUE)
            : null;
    if (prompt != null && !ValidationMiddleware.UUID.matcher(prompt).matches())
      errors.add(new Issue("prompt_id", "Invalid UUID", "invalid_format"));
    var date =
        b.containsKey("written_at")
            ? string(errors, "written_at", b.get("written_at"), 0, Integer.MAX_VALUE)
            : null;
    Instant written = null;
    if (date != null)
      try {
        written =
            date.length() == 10
                ? LocalDate.parse(date).atStartOfDay().toInstant(ZoneOffset.UTC)
                : Instant.parse(date);
        if (Math.abs(written.toEpochMilli()) > 8640000000000000L)
          throw new DateTimeException("Out of range");
      } catch (DateTimeException | ArithmeticException e) {
        errors.add(new Issue("written_at", "written_at must be a valid date", "custom"));
      }
    if (!errors.isEmpty()) throw new Invalid(errors);
    return new Journal.Input(mood, title, text, tags, prompt, written);
  }
}
