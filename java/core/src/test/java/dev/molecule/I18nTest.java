package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.I18n.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.*;

class I18nTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static JsonNode data;
  private static final Clock CLOCK =
      Clock.fixed(Instant.parse("2025-01-01T00:00:00Z"), ZoneOffset.UTC);

  @BeforeAll
  static void load() throws Exception {
    var proc =
        new ProcessBuilder("node", "../reference/i18n.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    data = JSON.readTree(proc.getInputStream());
    assertEquals(0, proc.waitFor());
    assertEquals(32, data.get("rows").size());
  }

  @Test
  void builtin() {
    compare(false);
  }

  @Test
  void simple() {
    compare(true);
  }

  private static void compare(boolean plural) {
    var core = new I18n(new BondRegistry());
    var initial =
        new ArrayList<Object>(
            List.of(
                core.hasProvider(),
                core.t(
                    "unknown",
                    Map.of("who", "visitor"),
                    new Options("Hi {{ who }} {{ missing }}", null, null)),
                core.hasProvider()));
    core.registerLocaleModule(
        Map.of(
            "zhTW",
            Map.of("name", "台灣"),
            "ignored",
            List.of(),
            "unused",
            3,
            "void",
            Map.of(),
            "bad",
            Map.of("nested", Map.of())));
    initial.addAll(
        List.of(
            core.hasProvider(),
            core.t("name", null, new Options(null, null, "zh-TW")),
            core.getLocale()));
    assertEquals(data.get("initial"), JSON.valueToTree(initial));
    assertEquals(2, core.getProvider().getLocales().size());
    var p = new SimpleI18n("en", plural, List.of(), CLOCK);
    core.setProvider(p);
    assertSame(p, core.getProvider());
    String error =
        assertThrows(IllegalArgumentException.class, () -> core.setLocale("missing")).getMessage();
    core.addTranslations(
        "en",
        Map.of(
            "user.name",
            "flat",
            "user",
            Map.of("name", "nested"),
            "only",
            "fallback",
            "cart_one",
            "{{ count }} item",
            "cart_other",
            "{{count}} items"),
        null);
    core.addTranslations("en", Map.of("a", "hello {{ who }}", "nested", Map.of("x", "a")), "g");
    core.addTranslations("en", Map.of("nested", Map.of("y", "b")), "g");
    var mismatches = new ArrayList<String>();
    for (var row : data.get("rows")) {
      if (row.get("plural").asBoolean() != plural) continue;
      String locale = row.get("locale").asText();
      if (!locale.equals("en"))
        core.addLocale(
            new LocaleConfig(locale, locale, null, locale.equals("ar") ? "rtl" : "ltr", null));
      core.setLocale(locale);
      assertEquals(row.get("error").asText(), error);
      assertEquals(row.get("exists").asBoolean(), p.exists("only"));
      assertEquals(row.get("direction").asText(), p.getDirection());
      var values = new LinkedHashMap<String, List<String>>();
      for (String key : List.of("texts", "forms", "numbers", "dates", "relative", "lists"))
        values.put(key, new ArrayList<>());
      for (String key :
          List.of("user.name", "g.a", "g.nested.x", "g.nested.y", "only", "cart", "missing"))
        for (double count : new double[] {0, 1, 1.5, 2, 3, 5, 11, 101}) {
          values
              .get("texts")
              .add(
                  core.t(
                      key,
                      Map.of("who", "$1 John"),
                      new Options("?? {{ count }} {{  who }} {{ xxx }}", count, null)));
          values.get("forms").add(I18n.getPluralForm(count, locale));
        }
      for (var options :
          Arrays.asList(
              null,
              new NumberOptions("currency", "USD", null, null, null),
              new NumberOptions("percent", null, null, null, null),
              new NumberOptions(null, null, null, 2, false)))
        for (double n : new double[] {0, 0.125, -1.55, 1440, 12345.6789})
          values.get("numbers").add(core.formatNumber(n, options));
      for (String type : List.of("conjunction", "disjunction", "unit"))
        values.get("lists").add(p.formatList(List.of("A", "B", "C"), type));
      for (String style : Arrays.asList(null, "long", "short", "full", "medium"))
        values
            .get("dates")
            .add(
                core.formatDate(
                    CLOCK.millis(),
                    new DateOptions(style, "medium".equals(style) ? "short" : null, false)));
      for (long offset :
          new long[] {-86400000, -60000, -500, 0, 2000, 59999, 60001, 86400000, 31536000000L})
        values.get("relative").add(core.formatRelativeTime(CLOCK.millis() + offset, null));
      for (String unit :
          List.of("seconds", "minute", "hour", "days", "weeks", "month", "quarter", "year"))
        values.get("relative").add(core.formatRelativeTime(CLOCK.millis() + 86400000, unit));
      values.forEach(
          (key, actual) -> {
            var expected = row.get(key);
            assertEquals(expected.size(), actual.size());
            for (int i = 0; i < actual.size(); i++)
              if (!expected.get(i).asText().equals(actual.get(i)))
                mismatches.add(
                    locale
                        + " "
                        + key
                        + " "
                        + i
                        + " "
                        + expected.get(i).asText()
                        + " != "
                        + actual.get(i));
          });
    }
    assertEquals(List.of(), mismatches);
    assertEquals("Invalid Date", core.formatDate("invalid", null));
    assertEquals("", core.formatNumber(Double.NaN, null));
  }
}
