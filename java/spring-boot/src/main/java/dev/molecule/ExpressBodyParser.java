package dev.molecule;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.regex.Pattern;

/** Express-compatible JSON and URL-encoded body parser bond for Molecule. */
public final class ExpressBodyParser implements BodyParser.JsonFactory {
  public static final int FORM_MAX_FIELDS = 100;
  public static final int FORM_MAX_FIELD_BYTES = 1024 * 1024;
  public static final int FORM_MAX_TOTAL_BYTES = 2 * 1024 * 1024;
  public static final long DEFAULT_JSON_LIMIT = 2L * 1024 * 1024;

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final Pattern URL_ENCODED_RE =
      Pattern.compile("^application/x-www-form-urlencoded(?:\\s*;|$)", Pattern.CASE_INSENSITIVE);
  private static final Pattern MULTIPART_RE =
      Pattern.compile("^multipart/", Pattern.CASE_INSENSITIVE);
  private static final Pattern BYTE_LIMIT_RE =
      Pattern.compile("^\\s*(\\d+(?:\\.\\d+)?)\\s*(b|kb|mb|gb)?\\s*$", Pattern.CASE_INSENSITIVE);

  public static final class BodyParseException extends RuntimeException {
    private static final long serialVersionUID = 1L;
    private final int statusCode;
    private final String errorKey;
    private final String type;

    public BodyParseException(int statusCode, String errorKey, String type, String message) {
      super(message);
      this.statusCode = statusCode;
      this.errorKey = errorKey;
      this.type = type;
    }

    public int statusCode() {
      return statusCode;
    }

    public String errorKey() {
      return errorKey;
    }

    public String type() {
      return type;
    }
  }

  public interface ReadableRequest extends Middleware.Request {
    InputStream bodyStream() throws IOException;
  }

  public static boolean isUrlEncoded(String contentType) {
    return contentType != null && URL_ENCODED_RE.matcher(contentType).find();
  }

  public static boolean isMultipartBody(String contentType) {
    return contentType != null && MULTIPART_RE.matcher(contentType).find();
  }

  public static long parseByteLimit(Object limit, long fallback) {
    if (limit == null) return fallback;
    if (limit instanceof Number n) return Math.max(0L, n.longValue());
    if (limit instanceof String s) {
      var m = BYTE_LIMIT_RE.matcher(s);
      if (!m.matches()) return fallback;
      double val = Double.parseDouble(m.group(1));
      String unit = m.group(2) == null ? "b" : m.group(2).toLowerCase(Locale.ROOT);
      return switch (unit) {
        case "b" -> (long) val;
        case "kb" -> (long) (val * 1024);
        case "mb" -> (long) (val * 1024 * 1024);
        case "gb" -> (long) (val * 1024 * 1024 * 1024);
        default -> fallback;
      };
    }
    return fallback;
  }

  public static Map<String, Object> parseUrlEncoded(String body) {
    var result = new LinkedHashMap<String, Object>();
    if (body == null || body.isEmpty()) return result;
    String[] pairs = body.split("&", -1);
    int fieldCount = 0;
    int totalBytes = 0;
    for (String pair : pairs) {
      if (pair.isEmpty()) continue;
      if (++fieldCount > FORM_MAX_FIELDS) {
        throw new BodyParseException(
            413,
            "middleware.error.payloadTooLarge",
            "entity.too.large",
            "A URL-encoded body is over a limit: a field, the whole body, or the number of fields.");
      }
      int eq = pair.indexOf('=');
      String rawKey = eq >= 0 ? pair.substring(0, eq) : pair;
      String rawVal = eq >= 0 ? pair.substring(eq + 1) : "";
      String key;
      String val;
      try {
        key = URLDecoder.decode(rawKey, StandardCharsets.UTF_8);
        val = URLDecoder.decode(rawVal, StandardCharsets.UTF_8);
      } catch (IllegalArgumentException e) {
        throw new BodyParseException(
            400,
            "middleware.error.badRequest",
            "entity.parse.failed",
            "Malformed urlencoded form.");
      }
      int keyBytes = key.getBytes(StandardCharsets.UTF_8).length;
      int valBytes = val.getBytes(StandardCharsets.UTF_8).length;
      if (valBytes > FORM_MAX_FIELD_BYTES) {
        throw new BodyParseException(
            413,
            "middleware.error.payloadTooLarge",
            "entity.too.large",
            "A URL-encoded body is over a limit: a field, the whole body, or the number of fields.");
      }
      totalBytes += keyBytes + valBytes;
      if (totalBytes > FORM_MAX_TOTAL_BYTES) {
        throw new BodyParseException(
            413,
            "middleware.error.payloadTooLarge",
            "entity.too.large",
            "A URL-encoded body is over a limit: a field, the whole body, or the number of fields.");
      }
      Object parsed = val;
      try {
        parsed = JSON.readValue(val, Object.class);
      } catch (Exception ignored) {
        // Keep string when not valid JSON
      }
      result.put(key, parsed);
    }
    return result;
  }

  public static Object parseJsonBody(
      byte[] raw, long limit, boolean strict, String contentEncoding) {
    if (contentEncoding != null
        && !contentEncoding.isBlank()
        && !contentEncoding.equalsIgnoreCase("identity")) {
      throw new BodyParseException(
          415,
          "middleware.error.badRequest",
          "encoding.unsupported",
          "Unsupported content encoding: " + contentEncoding);
    }
    if (raw.length > limit) {
      throw new BodyParseException(
          413, "middleware.error.payloadTooLarge", "entity.too.large", "request entity too large");
    }
    String text = new String(raw, StandardCharsets.UTF_8).trim();
    if (text.isEmpty()) return Map.of();
    if (strict && !text.startsWith("{") && !text.startsWith("[")) {
      throw new BodyParseException(
          400, "middleware.error.badRequest", "entity.parse.failed", "Unexpected token in JSON");
    }
    try {
      return JSON.readValue(text, Object.class);
    } catch (Exception e) {
      throw new BodyParseException(
          400, "middleware.error.badRequest", "entity.parse.failed", e.getMessage());
    }
  }

  private static byte[] readLimited(InputStream in, long maxBytes) throws IOException {
    var out = new ByteArrayOutputStream();
    byte[] buf = new byte[8192];
    long total = 0;
    int read;
    while ((read = in.read(buf)) >= 0) {
      total += read;
      if (total > maxBytes) {
        throw new BodyParseException(
            413,
            "middleware.error.payloadTooLarge",
            "entity.too.large",
            "request entity too large");
      }
      out.write(buf, 0, read);
    }
    return out.toByteArray();
  }

  private static byte[] extractBytes(Middleware.Request req, long limit) throws IOException {
    Object pre = req.attributes().get("rawBodyBytes");
    if (pre instanceof byte[] b) return b;
    Object preStr = req.attributes().get("rawBody");
    if (preStr instanceof String s) return s.getBytes(StandardCharsets.UTF_8);
    if (req instanceof ReadableRequest rr) return readLimited(rr.bodyStream(), limit + 1);
    if (req instanceof ServletMiddleware.Incoming inc)
      return readLimited(inc.request().getInputStream(), limit + 1);
    return new byte[0];
  }

  private static boolean matchesJsonType(String contentType, List<String> allowedTypes) {
    if (contentType == null || contentType.isBlank()) return false;
    String media = contentType.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
    if (allowedTypes == null || allowedTypes.isEmpty()) {
      return media.equals("application/json") || media.endsWith("+json");
    }
    for (String pattern : allowedTypes) {
      String p = pattern.trim().toLowerCase(Locale.ROOT);
      if (p.equals("*/*") || p.equals(media)) return true;
      if (p.startsWith("*/+") && media.endsWith(p.substring(2))) return true;
      if (p.endsWith("/*") && media.startsWith(p.substring(0, p.length() - 1))) return true;
    }
    return false;
  }

  public Middleware provider() {
    var defaultJson = create(new BodyParser.JsonOptions(DEFAULT_JSON_LIMIT, true, null));
    return (req, res, next) -> {
      String contentType = req.header("content-type");
      if (contentType == null) contentType = req.header("Content-Type");
      if (isMultipartBody(contentType)) {
        req.attributes().putIfAbsent("body", new LinkedHashMap<String, Object>());
        next.proceed();
        return;
      }
      if (isUrlEncoded(contentType)) {
        try {
          byte[] bytes = extractBytes(req, FORM_MAX_TOTAL_BYTES * 2L);
          if (bytes.length > 0) {
            req.attributes().put("rawBody", new String(bytes, StandardCharsets.UTF_8));
          }
          var parsed = parseUrlEncoded(new String(bytes, StandardCharsets.UTF_8));
          req.attributes().put("body", parsed);
          next.proceed();
        } catch (BodyParseException ex) {
          req.attributes().put("bodyError", ex);
          if (res instanceof ExpressCors.Headers h) {
            h.set("Content-Type", "application/json");
            h.end(ex.statusCode());
          }
          next.proceed(ex);
        } catch (IOException ex) {
          next.proceed(ex);
        }
        return;
      }
      defaultJson.handle(
          req,
          res,
          err -> {
            if (err == null)
              req.attributes().putIfAbsent("body", new LinkedHashMap<String, Object>());
            next.proceed(err);
          });
    };
  }

  @Override
  public Middleware create(BodyParser.JsonOptions options) {
    long limit = parseByteLimit(options == null ? null : options.limit(), DEFAULT_JSON_LIMIT);
    boolean strict = options == null || options.strict() == null || options.strict();
    List<String> types = options == null ? null : options.type();
    return (req, res, next) -> {
      String contentType = req.header("content-type");
      if (contentType == null) contentType = req.header("Content-Type");
      if (!matchesJsonType(contentType, types)) {
        req.attributes().putIfAbsent("body", new LinkedHashMap<String, Object>());
        next.proceed();
        return;
      }
      String encoding = req.header("content-encoding");
      if (encoding == null) encoding = req.header("Content-Encoding");
      try {
        byte[] bytes = extractBytes(req, limit);
        if (bytes.length > 0) {
          req.attributes().put("rawBody", new String(bytes, StandardCharsets.UTF_8));
        }
        Object parsed = parseJsonBody(bytes, limit, strict, encoding);
        req.attributes().put("body", parsed);
        next.proceed();
      } catch (BodyParseException ex) {
        req.attributes().put("bodyError", ex);
        next.proceed(ex);
      } catch (IOException ex) {
        next.proceed(ex);
      }
    };
  }
}
