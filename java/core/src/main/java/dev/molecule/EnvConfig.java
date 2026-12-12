package dev.molecule;

import dev.molecule.Config.*;
import java.util.*;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

public final class EnvConfig implements Config.Provider {
  private final Map<String, String> env;

  public EnvConfig(Map<String, String> env) {
    this.env = env;
  }

  public String get(String key, String fallback) {
    return Objects.toString(env.get(key), fallback);
  }

  private static String missing(String key) {
    return "Required configuration '" + key + "' is not set.";
  }

  public String getRequired(String key) {
    if (!has(key)) throw new IllegalArgumentException(missing(key));
    return env.get(key);
  }

  public Map<String, String> getAll() {
    return new LinkedHashMap<>(env);
  }

  public boolean has(String key) {
    return env.get(key) != null;
  }

  public void set(String key, Object value) {
    env.put(key, String.valueOf(value));
  }

  private static String decimal(double number) {
    return java.math.BigDecimal.valueOf(number).stripTrailingZeros().toPlainString();
  }

  public Result validate(List<Schema> schema) {
    var errors = new ArrayList<Problem>();
    for (var rule : schema) {
      String key = rule.key(), value = env.get(key);
      if (value == null) {
        if (rule.required()) errors.add(new Problem(key, missing(key)));
        continue;
      }
      String prefix = "Configuration '" + key + "' ";
      if ("number".equals(rule.type())) {
        var n = Config.number(value, null);
        if (n == null) errors.add(new Problem(key, prefix + "must be a number."));
        else {
          if (rule.min() != null && n < rule.min())
            errors.add(new Problem(key, prefix + "must be at least " + decimal(rule.min()) + "."));
          if (rule.max() != null && n > rule.max())
            errors.add(new Problem(key, prefix + "must be at most " + decimal(rule.max()) + "."));
        }
      }
      if ("boolean".equals(rule.type())
          && !Set.of("true", "false", "1", "0").contains(value.toLowerCase(Locale.ROOT)))
        errors.add(new Problem(key, prefix + "must be a boolean (true/false/1/0)."));
      if ("json".equals(rule.type()) && Config.parse(value, null) == null)
        errors.add(new Problem(key, prefix + "must be valid JSON."));
      if (rule.pattern() != null
          && !rule.pattern().isEmpty()
          && !Pattern.compile(rule.pattern()).matcher(value).find())
        errors.add(new Problem(key, prefix + "does not match pattern '" + rule.pattern() + "'."));
      if (rule.choices() != null && !rule.choices().contains(value))
        errors.add(
            new Problem(
                key,
                prefix
                    + "must be one of: "
                    + rule.choices().stream().map(String::valueOf).collect(Collectors.joining(", "))
                    + "."));
    }
    return new Result(errors.isEmpty(), List.copyOf(errors), List.of());
  }
}
