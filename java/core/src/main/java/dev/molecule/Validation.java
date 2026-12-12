package dev.molecule;

import java.util.List;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/** Runtime-neutral schema adapters for the published validation helpers. */
public final class Validation {
  private Validation() {}

  private static final Pattern UUID =
      Pattern.compile(
          "^[0-9a-f]{8}-[0-9a-f]{4}-[0-5][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}$",
          Pattern.CASE_INSENSITIVE);
  private static final Pattern UUID_9562 =
      Pattern.compile(
          "^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-8][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}|ffffffff-ffff-ffff-ffff-ffffffffffff)$",
          Pattern.CASE_INSENSITIVE);

  public static boolean isUuid9562(String value) {
    return value != null && UUID_9562.matcher(value).matches();
  }

  private static final Pattern EMAIL =
      Pattern.compile(
          "^[^\\s\\u00a0\\ufeff\\p{Z}\\u2028\\u2029@]+@[^\\s\\u00a0\\ufeff\\p{Z}\\u2028\\u2029@]+\\.[^\\s\\u00a0\\ufeff\\p{Z}\\u2028\\u2029@]+$");
  private static final Pattern STRICT_EMAIL =
      Pattern.compile(
          "^(([^<>()\\[\\]\\\\.,;:\\s\\u00a0\\ufeff\\p{Z}\\u2028\\u2029@\"]+(\\.[^<>()\\[\\]\\\\.,;:\\s\\u00a0\\ufeff\\p{Z}\\u2028\\u2029@\"]+)*)|(\"[^\\n\\r\\u2028\\u2029]+\"))@(((\\[|)[0-9]{1,3}\\.[0-9]{1,3}\\.[0-9]{1,3}\\.[0-9]{1,3}(\\]|))|(([a-zA-Z\\-0-9]+\\.)+[a-zA-Z]{2,}))$");

  public static boolean isUuid(String value) {
    return value != null && UUID.matcher(value).matches();
  }

  public static boolean isEmail(String value) {
    return isEmail(value, false);
  }

  public static boolean isEmail(String value, boolean strict) {
    return value != null && (strict ? STRICT_EMAIL : EMAIL).matcher(value).matches();
  }

  public record Issue(List<String> path, String message) implements java.io.Serializable {
    public Issue {
      path = List.copyOf(path);
    }
  }

  public static final class ValidationException extends IllegalArgumentException {
    private static final long serialVersionUID = 1L;
    private final Issue[] issues;

    public ValidationException(List<Issue> issues) {
      super(issues.stream().map(Issue::message).collect(Collectors.joining(", ")));
      this.issues = issues.toArray(Issue[]::new);
    }

    public List<Issue> issues() {
      return List.of(issues);
    }
  }

  @FunctionalInterface
  public interface Schema<T> {
    T parse(Object data);
  }

  public record Result<T>(T data, ValidationException error) {
    public boolean success() {
      return error == null;
    }
  }

  public static <T> Result<T> safeParse(Schema<T> schema, Object data) {
    try {
      return new Result<>(schema.parse(data), null);
    } catch (ValidationException error) {
      return new Result<>(null, error);
    }
  }

  public static <T> T validate(Schema<T> schema, Object data) {
    return schema.parse(data);
  }

  public static <T> T getValidProps(String name, Schema<T> schema, Object props) {
    var result = safeParse(schema, props);
    if (result.success()) return result.data();
    throw new IllegalArgumentException(
        result.error().issues().stream()
            .map(e -> name + "." + String.join(".", e.path()) + ": " + e.message())
            .collect(Collectors.joining(", ")));
  }
}
