package dev.molecule;

import jakarta.servlet.http.HttpServletRequest;
import java.util.Map;
import org.springframework.boot.autoconfigure.condition.*;
import org.springframework.context.annotation.Bean;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/me/notification-preferences")
@ConditionalOnProperty(name = "molecule.notifications-preferences", havingValue = "true")
public class PreferenceRoutes extends ResourceRoutes {
  private final NotificationPreferences preferences;

  @Bean
  @ConditionalOnMissingBean(NotificationPreferences.class)
  static NotificationPreferences preferences(BondRegistry registry) {
    if (registry.require("datastore", Database.Store.class) instanceof JdbcResourceStore jdbc)
      jdbc.installPreferences();
    return new NotificationPreferences(new Database(registry), java.time.Clock.systemUTC());
  }

  public PreferenceRoutes(UserRoutes auth, NotificationPreferences preferences) {
    super(auth);
    this.preferences = preferences;
  }

  @GetMapping
  public ResponseEntity<?> getPreferences(HttpServletRequest req) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    try {
      return ResponseEntity.ok(Map.of("preferences", preferences.getPreferences(user)));
    } catch (Exception ex) {
      return failed(
          "notificationsPreferences.error.loadFailed",
          "Failed to load notification preferences",
          ex);
    }
  }

  @PutMapping
  public ResponseEntity<?> updatePreferences(
      HttpServletRequest req, @RequestBody(required = false) Object body) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    Map<String, Map<String, Boolean>> patch;
    try {
      patch = NotificationPreferences.parsePatch(body);
    } catch (IllegalArgumentException ex) {
      return ResponseEntity.badRequest()
          .body(
              Map.of(
                  "error",
                  "Invalid notification preferences payload",
                  "errorKey",
                  "notificationsPreferences.error.validationFailed"));
    }
    try {
      return ResponseEntity.ok(Map.of("preferences", preferences.updatePreferences(user, patch)));
    } catch (Exception ex) {
      return failed(
          "notificationsPreferences.error.updateFailed",
          "Failed to update notification preferences",
          ex);
    }
  }
}
