package dev.molecule;

import com.ibm.icu.text.*;
import com.ibm.icu.util.ULocale;
import dev.molecule.I18n.*;
import java.time.*;
import java.util.*;

public final class SimpleI18n implements I18n.Provider {
  private static final Set<String> RTL = Set.of("ar", "he", "fa", "ur", "ps", "sd", "yi");
  private static final Map<String, Long> UNITS =
      Map.of(
          "second",
          1000L,
          "minute",
          60000L,
          "hour",
          3600000L,
          "day",
          86400000L,
          "week",
          604800000L,
          "month",
          2592000000L,
          "quarter",
          7776000000L,
          "year",
          31536000000L);
  private final Map<String, LocaleConfig> configs = new LinkedHashMap<>();
  private final Map<String, Map<String, Object>> messages = new HashMap<>();
  private volatile String current;
  private final boolean plural;
  private final Clock clock;

  public SimpleI18n(String initial, boolean plural) {
    this(initial, plural, List.of(), Clock.systemDefaultZone());
  }

  public SimpleI18n(String initial, boolean plural, List<LocaleConfig> locales, Clock clock) {
    this.plural = plural;
    current = initial;
    this.clock = clock;
    for (var cfg : locales) addLocale(cfg);
    if (plural) {
      if (!configs.containsKey("en"))
        addLocale(new LocaleConfig("en", "English", null, "ltr", Map.of()));
    } else if (!configs.containsKey(initial))
      addLocale(new LocaleConfig(initial, initial, null, null, null));
  }

  public String getLocale() {
    return current;
  }

  public synchronized void setLocale(String locale) {
    if (!configs.containsKey(locale))
      throw new IllegalArgumentException("Locale \"" + locale + "\" not found");
    current = locale;
  }

  public synchronized List<LocaleConfig> getLocales() {
    return List.copyOf(configs.values());
  }

  public synchronized void addLocale(LocaleConfig config) {
    configs.put(config.code(), config);
    if (plural)
      messages.put(
          config.code(),
          merge(Map.of(), config.translations() == null ? Map.of() : config.translations()));
    else messages.putIfAbsent(config.code(), new LinkedHashMap<>());
  }

  private static Map<String, Object> merge(Map<?, ?> old, Map<?, ?> update) {
    var result = new LinkedHashMap<String, Object>();
    old.forEach((k, v) -> result.put(k.toString(), v));
    update.forEach(
        (raw, value) -> {
          String key = raw.toString();
          if (Set.of("__proto__", "prototype", "constructor").contains(key)) return;
          result.put(
              key,
              value instanceof Map<?, ?> sub
                  ? merge(result.get(key) instanceof Map<?, ?> prev ? prev : Map.of(), sub)
                  : value);
        });
    return Collections.unmodifiableMap(result);
  }

  public synchronized void addTranslations(String code, Map<String, ?> values, String namespace) {
    configs.putIfAbsent(code, new LocaleConfig(code, code, null, null, null));
    var merged =
        merge(
            messages.getOrDefault(code, Map.of()),
            namespace == null || namespace.isEmpty() ? values : Map.of(namespace, values));
    messages.put(code, merged);
    var cfg = configs.get(code);
    if (plural)
      configs.put(
          code, new LocaleConfig(code, cfg.name(), cfg.nativeName(), cfg.direction(), merged));
  }

  private String lookup(String code, String key, String form) {
    var table = messages.getOrDefault(code, Map.of());
    if (form != null) {
      String found = I18n.getNestedValue(table, key + "_" + form);
      if (found == null || found.isEmpty()) found = I18n.getNestedValue(table, key + "_other");
      if (found != null) return found;
    }
    return I18n.getNestedValue(table, key);
  }

  public synchronized String t(String key, Map<String, ?> values, Options opts) {
    if (opts == null) opts = new Options(null, null, null);
    String target =
        opts.locale() == null || (!plural && opts.locale().isEmpty()) ? current : opts.locale();
    String form = null;
    if (plural && opts.count() != null) {
      form = I18n.getPluralForm(opts.count().doubleValue(), target);
      var map = new HashMap<String, Object>();
      map.put("count", opts.count());
      if (values != null) map.putAll(values);
      values = map;
    }
    String text = lookup(target, key, form);
    if (text == null && !target.equals("en")) text = lookup("en", key, form);
    if (text == null) text = Objects.requireNonNullElse(opts.defaultValue(), key);
    return I18n.interpolate(text, values);
  }

  public synchronized boolean exists(String key) {
    return lookup(current, key, null) != null || (plural && lookup("en", key, null) != null);
  }

  public synchronized String getDirection() {
    if (!plural) return RTL.contains(current.split("-", 2)[0]) ? "rtl" : "ltr";
    var config = configs.get(current);
    return config == null || config.direction() == null ? "ltr" : config.direction();
  }

  private ULocale locale() {
    return ULocale.forLanguageTag(current);
  }

  public String formatList(List<String> values, String type) {
    var style =
        switch (Objects.requireNonNullElse(type, "conjunction")) {
          case "unit" -> ListFormatter.Type.UNITS;
          case "disjunction" -> ListFormatter.Type.OR;
          default -> ListFormatter.Type.AND;
        };
    return ListFormatter.getInstance(locale(), style, ListFormatter.Width.WIDE).format(values);
  }

  public String formatNumber(double value, NumberOptions options) {
    if (!Double.isFinite(value)) return "";
    var o = options == null ? new NumberOptions(null, null, null, null, null) : options;
    var loc = locale();
    var fmt =
        switch (Objects.requireNonNullElse(o.style(), "decimal")) {
          case "percent" -> NumberFormat.getPercentInstance(loc);
          case "currency" -> {
            var money = NumberFormat.getCurrencyInstance(loc);
            money.setCurrency(
                com.ibm.icu.util.Currency.getInstance(Objects.requireNonNull(o.currency())));
            yield money;
          }
          case "unit" -> throw new IllegalArgumentException("Unit is required");
          default -> NumberFormat.getNumberInstance(loc);
        };
    if (fmt instanceof DecimalFormat decimal && o.useGrouping() == null)
      decimal.setMinimumGroupingDigits(DecimalFormat.MINIMUM_GROUPING_DIGITS_AUTO);
    if (o.useGrouping() != null) fmt.setGroupingUsed(o.useGrouping());
    if (o.minimumFractionDigits() != null) fmt.setMinimumFractionDigits(o.minimumFractionDigits());
    if (o.maximumFractionDigits() != null) fmt.setMaximumFractionDigits(o.maximumFractionDigits());
    fmt.setRoundingMode(java.math.RoundingMode.HALF_UP.ordinal());
    return fmt.format(value);
  }

  private static int style(String name) {
    return name == null
        ? DateFormat.NONE
        : switch (name) {
          case "full" -> DateFormat.FULL;
          case "long" -> DateFormat.LONG;
          case "medium" -> DateFormat.MEDIUM;
          default -> DateFormat.SHORT;
        };
  }

  public String formatDate(Object value, DateOptions options) {
    long time;
    try {
      time =
          switch (value) {
            case Number n -> n.longValue();
            case Date d -> d.getTime();
            case Instant i -> i.toEpochMilli();
            case LocalDate date -> date.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli();
            case String s ->
                s.length() == 10
                    ? LocalDate.parse(s).atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
                    : Instant.parse(s).toEpochMilli();
            default -> throw new DateTimeException("Invalid Date");
          };
    } catch (DateTimeException e) {
      return "Invalid Date";
    }
    if (value instanceof Number n && !Double.isFinite(n.doubleValue())
        || Math.abs((double) time) > 8640000000000000L) return "Invalid Date";
    if (options != null && options.relative()) return formatRelativeTime(time, null);
    var fmt =
        options == null || options.dateStyle() == null && options.timeStyle() == null
            ? DateFormat.getInstanceForSkeleton("yMd", locale())
            : DateFormat.getDateTimeInstance(
                style(options.dateStyle()), style(options.timeStyle()), locale());
    fmt.setTimeZone(com.ibm.icu.util.TimeZone.getTimeZone(clock.getZone().getId()));
    return fmt.format(new Date(time)).replace('\u202f', ' ');
  }

  public String formatRelativeTime(long timestamp, String unit) {
    double diff = (double) timestamp - clock.millis();
    if (unit == null) {
      if (!plural) diff = Math.round(diff / 1000) * 1000.0;
      double abs = Math.abs(diff);
      unit =
          abs < 60000
              ? "second"
              : abs < 3600000
                  ? "minute"
                  : abs < 86400000
                      ? "hour"
                      : abs < 2592000000L ? "day" : abs < 31536000000L ? "month" : "year";
    } else unit = unit.replaceFirst("s$", "");
    long amount = Math.round(diff / UNITS.get(unit));
    var loc = locale();
    var fmt = NumberFormat.getNumberInstance(loc);
    if (fmt instanceof DecimalFormat decimal)
      decimal.setMinimumGroupingDigits(DecimalFormat.MINIMUM_GROUPING_DIGITS_AUTO);
    return RelativeDateTimeFormatter.getInstance(loc, fmt)
        .format(
            amount,
            RelativeDateTimeFormatter.RelativeDateTimeUnit.valueOf(unit.toUpperCase(Locale.ROOT)));
  }
}
