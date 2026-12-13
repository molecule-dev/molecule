package dev.molecule;

import com.ibm.icu.text.PluralRules;
import java.math.BigDecimal;
import java.time.*;
import java.util.*;
import java.util.regex.*;

public final class I18n {
  public record LocaleConfig(
      String code, String name, String nativeName, String direction, Map<String, ?> translations) {}

  public record Options(String defaultValue, Number count, String locale) {}

  public record NumberOptions(
      String style,
      String currency,
      Integer minimumFractionDigits,
      Integer maximumFractionDigits,
      Boolean useGrouping) {}

  public record DateOptions(String dateStyle, String timeStyle, boolean relative) {}

  public interface Provider {
    String getLocale();

    void setLocale(String locale);

    List<LocaleConfig> getLocales();

    void addLocale(LocaleConfig config);

    void addTranslations(String locale, Map<String, ?> translations, String namespace);

    String t(String key, Map<String, ?> values, Options options);

    boolean exists(String key);

    String formatNumber(double value, NumberOptions options);

    String formatDate(Object value, DateOptions options);

    String formatRelativeTime(long timestamp, String unit);

    String formatList(List<String> values, String type);

    String getDirection();
  }

  private final BondRegistry registry;
  private static final Pattern SLOT = Pattern.compile("\\{\\{\\s*(\\w+)\\s*}}");

  public I18n(BondRegistry registry) {
    this.registry = registry;
  }

  public static String getPluralForm(double count, String locale) {
    return PluralRules.forLocale(Locale.forLanguageTag(locale)).select(count);
  }

  public static String getNestedValue(Map<?, ?> values, String key) {
    if (values.get(key) instanceof String flat) return flat;
    Object current = values;
    for (String part : key.split("\\.", -1)) {
      if (!(current instanceof Map<?, ?> m)) return null;
      current = m.get(part);
    }
    return current instanceof String text ? text : null;
  }

  public static String interpolate(String text, Map<String, ?> values) {
    if (values == null) return text;
    return SLOT.matcher(text)
        .replaceAll(
            m -> {
              String key = m.group(1);
              Object value = values.get(key);
              String result = values.containsKey(key) ? String.valueOf(value) : "{{" + key + "}}";
              if (value instanceof Number n && Double.isFinite(n.doubleValue()))
                result = new BigDecimal(n.toString()).stripTrailingZeros().toPlainString();
              if (value instanceof Date date)
                result =
                    java.time.format.DateTimeFormatter.ofPattern("M/d/uuuu")
                        .withZone(ZoneId.systemDefault())
                        .format(date.toInstant());
              return Matcher.quoteReplacement(result);
            });
  }

  public void setProvider(Provider value) {
    registry.bond("i18n", value);
  }

  public boolean hasProvider() {
    return registry.isBonded("i18n");
  }

  public Provider getProvider() {
    synchronized (registry) {
      if (!hasProvider()) setProvider(new SimpleI18n("en", false));
      return registry.require("i18n", Provider.class);
    }
  }

  public void setLocale(String code) {
    getProvider().setLocale(code);
  }

  public String getLocale() {
    return getProvider().getLocale();
  }

  public void addLocale(LocaleConfig config) {
    getProvider().addLocale(config);
  }

  public void addTranslations(String code, Map<String, ?> values, String namespace) {
    getProvider().addTranslations(code, values, namespace);
  }

  public void registerLocaleModule(Map<String, ?> exports) {
    exports.forEach(
        (key, value) -> {
          if (value instanceof Map<?, ?> map
              && !map.isEmpty()
              && map.values().iterator().next() instanceof String) {
            var translations = new LinkedHashMap<String, Object>();
            map.forEach((k, v) -> translations.put(k.toString(), v));
            addTranslations("zhTW".equals(key) ? "zh-TW" : key, translations, null);
          }
        });
  }

  public void registerLocaleModule(LocaleCatalog catalog) {
    catalog
        .languages()
        .values()
        .forEach(d -> registerLocaleModule(Map.of(d.exportName(), d.messages())));
  }

  public String t(String key, Map<String, ?> values, Options options) {
    return registry
        .get("i18n", Provider.class)
        .map(p -> p.t(key, values, options))
        .orElseGet(
            () ->
                interpolate(
                    options != null && options.defaultValue() != null
                        ? options.defaultValue()
                        : key,
                    values));
  }

  public String formatNumber(double value, NumberOptions options) {
    return getProvider().formatNumber(value, options);
  }

  public String formatDate(Object value, DateOptions options) {
    return getProvider().formatDate(value, options);
  }

  public String formatRelativeTime(long timestamp, String unit) {
    return getProvider().formatRelativeTime(timestamp, unit);
  }
}
