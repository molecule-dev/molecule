package dev.molecule;

import jakarta.servlet.http.HttpServletRequest;
import java.util.Map;
import org.springframework.boot.autoconfigure.condition.*;
import org.springframework.context.annotation.Bean;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
@ConditionalOnProperty(name = "molecule.follows", havingValue = "true")
public class FollowRoutes extends ResourceRoutes {
  private final Follows follows;

  @Bean
  @ConditionalOnMissingBean(Follows.class)
  static Follows follows(BondRegistry registry) {
    if (registry.require("datastore", Database.Store.class) instanceof JdbcResourceStore jdbc)
      jdbc.installFollows();
    return new Follows(new Database(registry), java.time.Clock.systemUTC());
  }

  public FollowRoutes(UserRoutes auth, Follows follows) {
    super(auth);
    this.follows = follows;
  }

  private Follows.Pagination page(HttpServletRequest request) {
    return new Follows.Pagination(
        Math.clamp(parameter(request.getParameter("limit"), 20), 1, 500),
        parameter(request.getParameter("offset"), 0));
  }

  @PostMapping("/follow/{kind}/{target}")
  public ResponseEntity<?> create(
      HttpServletRequest req,
      @PathVariable("kind") String kind,
      @PathVariable("target") String target) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    try {
      return ResponseEntity.status(201).body(follows.follow(user, kind, target));
    } catch (Exception ex) {
      return failed("follow.error.createFailed", "Failed to follow", ex);
    }
  }

  @GetMapping("/{kind}/{target}/followers")
  public ResponseEntity<?> list(
      HttpServletRequest req,
      @PathVariable("kind") String kind,
      @PathVariable("target") String target) {
    try {
      return ResponseEntity.ok(follows.getFollowers(kind, target, page(req)));
    } catch (Exception ex) {
      return failed("follow.error.listFailed", "Failed to list followers", ex);
    }
  }

  @GetMapping("/following")
  public ResponseEntity<?> following(HttpServletRequest req) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    try {
      return ResponseEntity.ok(follows.getFollowing(user, page(req)));
    } catch (Exception ex) {
      return failed("follow.error.followingFailed", "Failed to list following", ex);
    }
  }

  @GetMapping("/follow/check/{kind}/{target}")
  public ResponseEntity<?> check(
      HttpServletRequest req,
      @PathVariable("kind") String kind,
      @PathVariable("target") String target) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    try {
      return ResponseEntity.ok(Map.of("following", follows.isFollowing(user, kind, target)));
    } catch (Exception ex) {
      return failed("follow.error.checkFailed", "Failed to check follow status", ex);
    }
  }

  @DeleteMapping("/follow/{kind}/{target}")
  public ResponseEntity<?> del(
      HttpServletRequest req,
      @PathVariable("kind") String kind,
      @PathVariable("target") String target) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    try {
      follows.unfollow(user, kind, target);
      return ResponseEntity.noContent().build();
    } catch (Exception ex) {
      return failed("follow.error.deleteFailed", "Failed to unfollow", ex);
    }
  }
}
