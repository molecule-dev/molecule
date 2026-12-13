package dev.molecule;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.boot.autoconfigure.condition.*;
import org.springframework.context.annotation.Bean;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/{kind}/{target}/reactions")
@ConditionalOnProperty(name = "molecule.reactions", havingValue = "true")
public class ReactionRoutes extends ResourceRoutes {
  private final Reactions reactions;

  @Bean
  @ConditionalOnMissingBean(Reactions.class)
  static Reactions reactions(BondRegistry registry) {
    if (registry.require("datastore", Database.Store.class) instanceof JdbcResourceStore jdbc)
      jdbc.installReactions();
    var shared =
        registry
            .get("resource-access-policies", ResourceAccessPolicies.class)
            .orElseGet(
                () -> {
                  var created = new ResourceAccessPolicies();
                  registry.bond("resource-access-policies", created);
                  return created;
                });
    return new Reactions(new Database(registry), java.time.Clock.systemUTC(), shared);
  }

  public ReactionRoutes(UserRoutes auth, Reactions reactions) {
    super(auth);
    this.reactions = reactions;
  }

  @PostMapping
  public ResponseEntity<?> create(
      HttpServletRequest req,
      @PathVariable("kind") String kind,
      @PathVariable("target") String target,
      @RequestBody(required = false) Object body) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    String type;
    try {
      type = Reactions.validate(body, false);
    } catch (IllegalArgumentException ex) {
      return invalid("reaction", ex);
    }
    try {
      return ResponseEntity.status(201).body(reactions.addReaction(kind, target, user, type));
    } catch (Reactions.Denied denied) {
      return missing();
    } catch (Exception ex) {
      return failed("reaction.error.createFailed", "Failed to add reaction", ex);
    }
  }

  @GetMapping
  public ResponseEntity<?> list(
      HttpServletRequest req,
      @PathVariable("kind") String kind,
      @PathVariable("target") String target) {
    String user = viewer(req);
    try {
      if (!reactions.canAccessReactionResource(kind, target, "read", user)) return missing();
      return ResponseEntity.ok(reactions.getReactionSummary(kind, target, user));
    } catch (Exception ex) {
      return failed("reaction.error.listFailed", "Failed to get reactions", ex);
    }
  }

  @DeleteMapping
  public ResponseEntity<?> del(
      HttpServletRequest req,
      @PathVariable("kind") String kind,
      @PathVariable("target") String target) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    try {
      if (!reactions.canAccessReactionResource(kind, target, "read", user)) return missing();
      reactions.removeReaction(kind, target, user, req.getParameter("type"));
      return ResponseEntity.noContent().build();
    } catch (Exception ex) {
      return failed("reaction.error.deleteFailed", "Failed to remove reaction", ex);
    }
  }
}
