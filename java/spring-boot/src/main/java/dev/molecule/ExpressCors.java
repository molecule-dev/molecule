package dev.molecule;

import java.util.*;

public final class ExpressCors implements Cors.Factory {
  public interface Headers extends Middleware.Response {
    String get(String key);

    void set(String key, String value);

    void end(int status);
  }

  private static void vary(Headers headers, String name) {
    var current = headers.get("Vary");
    if (current == null || current.isEmpty()) headers.set("Vary", name);
    else if (Arrays.stream(current.split(","))
        .map(String::strip)
        .noneMatch(v -> v.equals("*") || v.equalsIgnoreCase(name)))
      headers.set("Vary", current + ", " + name);
  }

  public Middleware create(Cors.Options options) {
    return (req, res, next) -> {
      var headers = (Headers) res;
      if (options.isDisabled()) {
        next.proceed();
        return;
      }
      String origin = req.header("origin");
      boolean preflight = "OPTIONS".equalsIgnoreCase(req.method());
      if (options.isWildcard()) {
        headers.set("Access-Control-Allow-Origin", "*");
      } else {
        if (options.allows(origin)) headers.set("Access-Control-Allow-Origin", origin);
        vary(headers, "Origin");
      }
      if (options.credentials()) headers.set("Access-Control-Allow-Credentials", "true");
      if (preflight) {
        var methods =
            options.methods() == null
                ? "GET,HEAD,PUT,PATCH,POST,DELETE"
                : String.join(",", options.methods());
        if (!methods.isEmpty()) headers.set("Access-Control-Allow-Methods", methods);
        String allowed;
        if (options.allowedHeaders() == null) {
          allowed = req.header("access-control-request-headers");
          vary(headers, "Access-Control-Request-Headers");
        } else allowed = String.join(",", options.allowedHeaders());
        if (allowed != null && !allowed.isEmpty())
          headers.set("Access-Control-Allow-Headers", allowed);
        if (options.maxAge() != null)
          headers.set("Access-Control-Max-Age", options.maxAge().toString());
      }
      if (options.exposedHeaders() != null && !options.exposedHeaders().isEmpty())
        headers.set("Access-Control-Expose-Headers", options.exposedHeaders());
      if (preflight && !Boolean.TRUE.equals(options.preflightContinue())) {
        headers.set("Content-Length", "0");
        headers.end(Objects.requireNonNullElse(options.optionsSuccessStatus(), 204));
      } else next.proceed();
    };
  }
}
