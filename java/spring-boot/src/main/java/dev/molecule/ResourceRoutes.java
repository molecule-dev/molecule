package dev.molecule;

import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import java.util.regex.*;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

abstract class ResourceRoutes {
  private final UserRoutes auth;

  ResourceRoutes(UserRoutes auth) {
    this.auth = auth;
  }

  protected String viewer(HttpServletRequest request) {
    var account = auth.current(request);
    return account == null ? null : account.profile().id();
  }

  private static ResponseEntity<?> error(int code, String key, String message) {
    return ResponseEntity.status(code).body(Map.of("error", message, "errorKey", key));
  }

  protected ResponseEntity<?> unauthorized() {
    return error(401, "resource.error.unauthorized", "Unauthorized.");
  }

  protected ResponseEntity<?> missing() {
    return error(404, "resource.error.notFound", "Not found.");
  }

  protected ResponseEntity<?> invalid(String resource, IllegalArgumentException ex) {
    return error(400, resource + ".error.validationFailed", ex.getMessage());
  }

  protected ResponseEntity<?> failed(String key, String message, Exception ex) {
    System.getLogger(getClass().getName())
        .log(System.Logger.Level.ERROR, message + " (" + ex.getClass().getSimpleName() + ")");
    return error(500, key, message);
  }

  private static final Pattern INTEGER = Pattern.compile("^[\\p{Z}\\s\\uFEFF]*([+-]?[0-9]+)");

  protected int parameter(String value, int fallback) {
    if (value == null) return fallback;
    var matcher = INTEGER.matcher(value);
    if (!matcher.find()) return fallback;
    int result = (int) Double.parseDouble(matcher.group(1));
    return result == 0 ? fallback : result;
  }
}
