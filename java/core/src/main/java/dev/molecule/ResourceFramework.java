package dev.molecule;

import java.sql.SQLException;
import java.time.Instant;
import java.util.*;
import java.util.function.Function;
import java.util.regex.Pattern;

/**
 * Base REST resource CRUD factories, request/response adapters, and route helpers
 * (@molecule/api-resource).
 */
public final class ResourceFramework {
  public static final int DEFAULT_MAX_LIST_LIMIT = 100;
  private static final Pattern INTEGER = Pattern.compile("^\\s*([+-]?\\d+)");

  private ResourceFramework() {}

  public record Resource(
      String name,
      String tableName,
      Validation.Schema<Map<String, Object>> schema,
      List<String> allowedFields) {
    public Resource(String name, String tableName, Validation.Schema<Map<String, Object>> schema) {
      this(name, tableName, schema, List.of());
    }
  }

  public record Response(int statusCode, Map<String, String> headers, Object body) {
    public Response(int statusCode, Object body) {
      this(statusCode, Map.of(), body);
    }

    public Response {
      headers = headers == null ? Map.of() : Map.copyOf(headers);
    }
  }

  public record Request(
      String method,
      String path,
      Map<String, String> params,
      Map<String, Object> query,
      Map<String, String> headers,
      Object body,
      Map<String, Object> locals) {
    public Request {
      params = params == null ? Map.of() : new LinkedHashMap<>(params);
      query = query == null ? Map.of() : new LinkedHashMap<>(query);
      headers = headers == null ? Map.of() : new LinkedHashMap<>(headers);
      locals = locals == null ? new LinkedHashMap<>() : locals;
    }

    public Request withOverrides(
        Map<String, String> newParams,
        Map<String, Object> newQuery,
        Object newBody,
        Map<String, String> newHeaders) {
      return new Request(
          method,
          path,
          newParams != null ? newParams : params,
          newQuery != null ? newQuery : query,
          newHeaders != null ? newHeaders : headers,
          newBody != null ? newBody : body,
          locals);
    }
  }

  public record RequestAdaptation(
      Map<String, String> params,
      Map<String, Object> query,
      Object body,
      Map<String, String> headers,
      Response response) {
    public static RequestAdaptation body(Object body) {
      return new RequestAdaptation(null, null, body, null, null);
    }

    public static RequestAdaptation respond(Response response) {
      return new RequestAdaptation(null, null, null, null, response);
    }
  }

  @FunctionalInterface
  public interface Handler {
    Response handle(Request request) throws Exception;
  }

  public record HandlerOptions(
      Function<Request, RequestAdaptation> mapRequest, Function<Response, Response> mapResponse) {
    public static HandlerOptions none() {
      return new HandlerOptions(null, null);
    }
  }

  public static Handler adaptHandler(Handler handler, HandlerOptions options) {
    var opts = options == null ? HandlerOptions.none() : options;
    return req -> {
      Request effective = req;
      Response result;
      if (opts.mapRequest() != null) {
        var adapted = opts.mapRequest().apply(req);
        if (adapted != null && adapted.response() != null) {
          result = adapted.response();
        } else {
          if (adapted != null) {
            effective =
                req.withOverrides(
                    adapted.params(), adapted.query(), adapted.body(), adapted.headers());
          }
          result = handler.handle(effective);
        }
      } else {
        result = handler.handle(effective);
      }
      if (result == null) return null;
      return opts.mapResponse() != null ? opts.mapResponse().apply(result) : result;
    };
  }

  public static Handler createRequestHandler(Handler handler, HandlerOptions options) {
    var adapted = adaptHandler(handler, options);
    return req -> {
      try {
        return adapted.handle(req);
      } catch (Validation.ValidationException vex) {
        return respondError(400, "resource.error.validationFailed", vex.getMessage());
      } catch (IllegalArgumentException ex) {
        return respondError(400, "resource.error.badRequest", ex.getMessage());
      } catch (Exception ex) {
        return respondError(500, "resource.error.internal", "Internal server error.");
      }
    };
  }

  public static Response respondError(int statusCode, String errorKey, String error) {
    var body = new LinkedHashMap<String, Object>();
    body.put("error", error);
    body.put("errorKey", errorKey);
    return new Response(statusCode, Map.of("Content-Type", "application/json"), body);
  }

  // ---- Route helpers matching @molecule/api-resource/route-helpers ----

  public static String getUserId(Map<String, Object> locals) {
    if (locals == null) return null;
    Object session = locals.get("session");
    if (session instanceof Map<?, ?> m && m.get("userId") instanceof String id && !id.isEmpty()) {
      return id;
    }
    return null;
  }

  public static String getParamId(Request req, String name) {
    if (req == null || req.params() == null) return null;
    return req.params().get(name == null ? "id" : name);
  }

  public static String queryString(Object value) {
    if (!(value instanceof String s)) return null;
    String trimmed = s.trim();
    return trimmed.isEmpty() ? null : trimmed;
  }

  public static Integer queryLimit(Object value, int max) {
    if (value == null) return null;
    var m = INTEGER.matcher(String.valueOf(value));
    if (!m.find()) return null;
    try {
      int parsed = Integer.parseInt(m.group(1));
      return Math.min(max, Math.max(1, parsed));
    } catch (NumberFormatException ignored) {
      return null;
    }
  }

  public static Integer queryLimit(Object value) {
    return queryLimit(value, DEFAULT_MAX_LIST_LIMIT);
  }

  public static Integer queryOffset(Object value) {
    if (value == null) return null;
    var m = INTEGER.matcher(String.valueOf(value));
    if (!m.find()) return null;
    try {
      return Math.max(0, Integer.parseInt(m.group(1)));
    } catch (NumberFormatException ignored) {
      return null;
    }
  }

  public static Response sendUnauthorized() {
    return respondError(401, "resource.error.unauthorized", "Unauthorized.");
  }

  public static Response sendNotFound(String key, String fallback) {
    return respondError(
        404,
        key == null ? "resource.error.notFound" : key,
        fallback == null ? "Not found." : fallback);
  }

  public static Response sendForbidden(String key, String fallback) {
    return respondError(
        403,
        key == null ? "resource.error.forbidden" : key,
        fallback == null ? "Forbidden." : fallback);
  }

  public static Response sendValidationError(String key, List<Validation.Issue> issues) {
    String msg =
        issues.stream()
            .map(i -> String.join(".", i.path()) + ": " + i.message())
            .reduce((a, b) -> a + ", " + b)
            .orElse("Validation failed.");
    return respondError(400, key, msg);
  }

  // ---- Generic CRUD factories backed by Database.Store ----

  @FunctionalInterface
  public interface CreateOp {
    Response apply(Map<String, Object> props) throws SQLException;
  }

  @FunctionalInterface
  public interface ReadOp {
    Response apply(String id) throws SQLException;
  }

  @FunctionalInterface
  public interface UpdateOp {
    Response apply(String id, Map<String, Object> props) throws SQLException;
  }

  @FunctionalInterface
  public interface DeleteOp {
    Response apply(String id) throws SQLException;
  }

  @FunctionalInterface
  public interface QueryOp {
    Response apply(Database.Options options) throws SQLException;
  }

  public static CreateOp create(Resource resource, Database.Store store) {
    return props -> {
      var data = new LinkedHashMap<String, Object>(props == null ? Map.of() : props);
      String now = Instant.now().toString();
      data.putIfAbsent("id", UUID.randomUUID().toString());
      data.putIfAbsent("createdAt", now);
      data.putIfAbsent("updatedAt", now);
      if (resource.schema() != null) {
        var parsed = Validation.safeParse(resource.schema(), data);
        if (!parsed.success()) {
          return sendValidationError("resource.error.validationFailed", parsed.error().issues());
        }
        data = new LinkedHashMap<>(parsed.data());
      }
      var res = store.create(resource.tableName(), data);
      Map<String, Object> row = res.data() != null ? res.data() : data;
      return new Response(201, Map.of("props", row));
    };
  }

  public static ReadOp read(Resource resource, Database.Store store) {
    return id -> {
      if (id == null || id.isBlank()) {
        return respondError(400, "resource.error.invalidId", "Invalid ID.");
      }
      var found = store.findById(resource.tableName(), id);
      if (found.isEmpty()) return sendNotFound(null, null);
      return new Response(200, Map.of("props", found.get()));
    };
  }

  public static UpdateOp update(Resource resource, Database.Store store) {
    return (id, props) -> {
      if (id == null || id.isBlank()) {
        return respondError(400, "resource.error.invalidId", "Invalid ID.");
      }
      var patch = new LinkedHashMap<String, Object>(props == null ? Map.of() : props);
      patch.remove("id");
      patch.remove("createdAt");
      patch.put("updatedAt", Instant.now().toString());
      var res = store.updateById(resource.tableName(), id, patch);
      if (res.affected() == 0) return sendNotFound(null, null);
      var updated = store.findById(resource.tableName(), id).orElse(res.data());
      return new Response(200, Map.of("props", updated));
    };
  }

  public static DeleteOp del(Resource resource, Database.Store store) {
    return id -> {
      if (id == null || id.isBlank()) {
        return respondError(400, "resource.error.invalidId", "Invalid ID.");
      }
      var res = store.deleteById(resource.tableName(), id);
      if (res.affected() == 0) return sendNotFound(null, null);
      return new Response(200, Map.of("id", id));
    };
  }

  public static QueryOp query(Resource resource, Database.Store store) {
    return options -> {
      var rows = store.findMany(resource.tableName(), options);
      long total = store.count(resource.tableName(), options == null ? null : options.where());
      return new Response(200, Map.of("items", rows, "total", total));
    };
  }
}
