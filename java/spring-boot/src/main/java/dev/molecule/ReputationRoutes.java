package dev.molecule;

import org.springframework.boot.autoconfigure.condition.*;
import org.springframework.context.annotation.Bean;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/users/{id}")
@ConditionalOnProperty(name = "molecule.reputation", havingValue = "true")
public class ReputationRoutes extends ResourceRoutes {
  private final Reputation reputation;

  @Bean
  @ConditionalOnMissingBean(Reputation.class)
  static Reputation reputation(BondRegistry registry) {
    if (registry.require("datastore", Database.Store.class) instanceof JdbcResourceStore jdbc)
      jdbc.installReputation();
    return new Reputation(new Database(registry), java.time.Clock.systemUTC());
  }

  public ReputationRoutes(UserRoutes auth, Reputation reputation) {
    super(auth);
    this.reputation = reputation;
  }

  @GetMapping("/reputation")
  public ResponseEntity<?> score(@PathVariable("id") String id) {
    try {
      return ResponseEntity.ok(reputation.getScore(id));
    } catch (Exception ex) {
      return failed("reputation.error.readFailed", "Failed to read reputation", ex);
    }
  }

  @GetMapping("/badges")
  public ResponseEntity<?> badges(@PathVariable("id") String id) {
    try {
      return ResponseEntity.ok(reputation.listBadges(id));
    } catch (Exception ex) {
      return failed("reputation.error.badgesFailed", "Failed to list badges", ex);
    }
  }
}
