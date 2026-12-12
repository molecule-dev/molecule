package dev.molecule;

import java.util.*;
import java.util.function.*;
import java.util.regex.Pattern;

public final class ValidationMiddleware {
  public record Pagination(long page, long perPage, long total, long totalPages, boolean hasMore) {}

  public record Paginated<T>(List<T> data, Pagination pagination) {}

  public record Field(String field, String message) {}

  public record Issue(String field, String message, String code) implements java.io.Serializable {}

  public record Options(Integer status, Function<List<Issue>, Object> body) {}

  public record Schemas(
      Validation.Schema<?> body, Validation.Schema<?> params, Validation.Schema<?> query) {}

  public interface Response extends Middleware.Response {
    void json(int status, Object body);
  }

  public static final class Invalid extends IllegalArgumentException {
    private static final long serialVersionUID = 1L;
    private final Issue[] errors;

    public Invalid(List<Issue> issues) {
      super("Validation failed");
      errors = issues.toArray(Issue[]::new);
    }

    public List<Issue> issues() {
      return List.of(errors);
    }
  }

  public static <T> Paginated<T> paginated(List<T> data, long total, long page, long perPage) {
    return new Paginated<>(
        data,
        new Pagination(page, perPage, total, Math.ceilDiv(total, perPage), page * perPage < total));
  }

  public static <T> Map<String, T> success(T data) {
    return Collections.singletonMap("data", data);
  }

  public static Map<String, Object> error(String message, List<Field> errors) {
    return errors == null ? Map.of("error", message) : Map.of("error", message, "errors", errors);
  }

  private static final Pattern UUID =
      Pattern.compile(
          "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff");

  private static String type(Object value) {
    if (value == null) return "null";
    if (value instanceof String) return "string";
    if (value instanceof List<?>) return "array";
    if (value instanceof Number) return "number";
    if (value instanceof Boolean) return "boolean";
    return "object";
  }

  private static Issue wrong(String key, String expected, String got) {
    return new Issue(
        key, "Invalid input: expected " + expected + ", received " + got, "invalid_type");
  }

  private static Map<?, ?> object(Object value) {
    if (value instanceof Map<?, ?> m) return m;
    throw new Invalid(List.of(wrong("", "object", type(value))));
  }

  public static final Validation.Schema<Map<String, String>> idParamSchema =
      value -> {
        var params = object(value);
        var id = params.get("id");
        if (!(id instanceof String s))
          throw new Invalid(
              List.of(wrong("id", "string", params.containsKey("id") ? type(id) : "undefined")));
        if (!UUID.matcher(s).matches())
          throw new Invalid(List.of(new Issue("id", "Invalid UUID", "invalid_format")));
        return Map.of("id", s);
      };
  public static final Validation.Schema<Map<String, Object>> paginationSchema =
      value -> pagination(value, false);
  public static final Validation.Schema<Map<String, Object>> searchQuerySchema =
      value -> pagination(value, true);

  private static double number(Object value) {
    if (value == null) return 0;
    if (value instanceof Number n) return n.doubleValue();
    if (value instanceof Boolean b) return b ? 1 : 0;
    String s = WorkflowCondition.string(value).strip();
    if (s.isEmpty()) return 0;
    try {
      if (s.matches("0[xX][a-fA-F0-9]+"))
        return new java.math.BigInteger(s.substring(2), 16).doubleValue();
      if (s.matches("0[bB][01]+")) return new java.math.BigInteger(s.substring(2), 2).doubleValue();
      if (s.matches("0[oO][0-7]+"))
        return new java.math.BigInteger(s.substring(2), 8).doubleValue();
      if (!s.matches("[+-]?(?:Infinity|(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?)"))
        return Double.NaN;
      return Double.parseDouble(s);
    } catch (NumberFormatException e) {
      return Double.NaN;
    }
  }

  private static Map<String, Object> pagination(Object value, boolean search) {
    var m = object(value);
    var result = new LinkedHashMap<String, Object>();
    var errors = new ArrayList<Issue>();
    for (String key : List.of("page", "perPage")) {
      boolean page = key.equals("page");
      double n = m.containsKey(key) ? number(m.get(key)) : (page ? 1 : 20);
      if (!Double.isFinite(n))
        errors.add(wrong(key, "number", Double.isNaN(n) ? "NaN" : "Infinity"));
      else if (Math.rint(n) != n) errors.add(wrong(key, "int", "number"));
      else {
        if (n > 9007199254740991L)
          errors.add(new Issue(key, "Too big: expected int to be <=9007199254740991", "too_big"));
        if (n < -9007199254740991L)
          errors.add(
              new Issue(key, "Too small: expected int to be >=-9007199254740991", "too_small"));
        if (n <= 0) errors.add(new Issue(key, "Too small: expected number to be >0", "too_small"));
        if (!page && n > 100)
          errors.add(new Issue(key, "Too big: expected number to be <=100", "too_big"));
        result.put(key, (long) n);
      }
    }
    for (String key : List.of("sort", "order", "q")) {
      if (key.equals("order")) {
        Object order = m.containsKey(key) ? m.get(key) : "desc";
        if (!"asc".equals(order) && !"desc".equals(order))
          errors.add(
              new Issue(key, "Invalid option: expected one of \"asc\"|\"desc\"", "invalid_value"));
        else result.put(key, order);
      } else if (m.containsKey(key) && (search || key.equals("sort"))) {
        if (m.get(key) instanceof String s) result.put(key, s);
        else errors.add(wrong(key, "string", type(m.get(key))));
      }
    }
    if (!errors.isEmpty()) throw new Invalid(errors);
    return result;
  }

  public Middleware validate(Schemas schemas, Options options) {
    return (request, response, next) -> {
      var values = request.attributes();
      try {
        if (schemas.body != null) values.put("body", schemas.body.parse(values.get("body")));
        if (schemas.params != null)
          values.put("params", schemas.params.parse(values.get("params")));
        if (schemas.query != null) values.put("query", schemas.query.parse(values.get("query")));
      } catch (Invalid error) {
        int status = options == null || options.status == null ? 400 : options.status;
        var issues = error.issues();
        ((Response) response)
            .json(
                status,
                options == null || options.body == null
                    ? Map.of("error", "Validation failed", "errors", issues)
                    : options.body.apply(issues));
        return;
      }
      next.proceed();
    };
  }

  public Middleware validateBody(Validation.Schema<?> schema, Options options) {
    return validate(new Schemas(schema, null, null), options);
  }

  public Middleware validateParams(Validation.Schema<?> schema, Options options) {
    return validate(new Schemas(null, schema, null), options);
  }

  public Middleware validateQuery(Validation.Schema<?> schema, Options options) {
    return validate(new Schemas(null, null, schema), options);
  }
}
