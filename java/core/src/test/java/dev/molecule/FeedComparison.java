package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.time.*;
import java.time.format.*;
import java.util.*;

final class FeedComparison {
  static void compare(JsonNode expected, Object actual) throws Exception {
    if (actual == null) {
      assertTrue(expected == null || expected.isNull());
      return;
    }
    assertNotNull(expected);
    if (actual instanceof Instant t)
      assertEquals(
          expected.textValue(),
          new DateTimeFormatterBuilder().appendInstant(3).toFormatter().format(t));
    else if (actual instanceof Number v) {
      assertTrue(expected.isNumber());
      assertEquals(expected.doubleValue(), v.doubleValue());
    } else if (actual instanceof List<?> list) {
      assertEquals(expected.size(), list.size());
      for (int i = 0; i < list.size(); i++) compare(expected.get(i), list.get(i));
    } else if (actual.getClass().isRecord()) {
      var names = new HashSet<String>();
      for (var f : actual.getClass().getRecordComponents()) {
        names.add(f.getName());
        compare(expected.get(f.getName()), f.getAccessor().invoke(actual));
      }
      for (var f : expected.properties()) assertTrue(names.contains(f.getKey()));
    } else assertEquals(expected.textValue(), actual);
  }
}
