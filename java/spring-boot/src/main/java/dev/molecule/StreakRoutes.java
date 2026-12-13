package dev.molecule;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.boot.autoconfigure.condition.*;
import org.springframework.context.annotation.Bean;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/streaks/{kind}")
@ConditionalOnProperty(name = "molecule.streak", havingValue = "true")
public class StreakRoutes extends ResourceRoutes {
  private final Streaks service;

  @Bean
  @ConditionalOnMissingBean(Streaks.class)
  static Streaks streaks(
      BondRegistry registry,
      org.springframework.beans.factory.ObjectProvider<Streaks.Resolver> policy) {
    if (registry.require("datastore", Database.Store.class) instanceof JdbcResourceStore jdbc)
      jdbc.installStreaks();
    var streaks = new Streaks(new Database(registry), java.time.Clock.systemUTC());
    policy.ifAvailable(streaks::setStreakConfigResolver);
    return streaks;
  }

  public StreakRoutes(UserRoutes auth, Streaks service) {
    super(auth);
    this.service = service;
  }

  @GetMapping
  public ResponseEntity<?> read(HttpServletRequest req, @PathVariable("kind") String kind) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    try {
      return ResponseEntity.ok(service.getStreak(user, kind));
    } catch (Exception ex) {
      return failed("streak.error.readFailed", "Failed to read streak", ex);
    }
  }

  @PostMapping
  public ResponseEntity<?> record(HttpServletRequest req, @PathVariable("kind") String kind) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    try {
      return ResponseEntity.ok(
          service.recordActivity(
              user, service.resolveStreakConfig(new Streaks.Context(kind, user)), null));
    } catch (Exception ex) {
      return failed("streak.error.recordFailed", "Failed to record streak activity", ex);
    }
  }

  @PostMapping("/freeze")
  public ResponseEntity<?> freeze(HttpServletRequest req, @PathVariable("kind") String kind) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    try {
      return ResponseEntity.ok(
          service.consumeFreeze(
              user, service.resolveStreakConfig(new Streaks.Context(kind, user))));
    } catch (Exception ex) {
      return failed("streak.error.freezeFailed", "Failed to consume streak freeze", ex);
    }
  }
}
