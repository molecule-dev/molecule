package dev.molecule;

import dev.molecule.ResourceStore.Comment;
import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;

@org.springframework.boot.autoconfigure.condition.ConditionalOnProperty(
    name = "molecule.comments",
    havingValue = "true")
@RestController
@RequestMapping("/api")
public class CommentRoutes {
  private final ResourceStore store;
  private final UserRoutes auth;
  private final Map<String, Integer> counts = new HashMap<>();
  private long window;

  public CommentRoutes(BondRegistry registry, UserRoutes auth) {
    this.store = registry.require("database", ResourceStore.class);
    this.auth = auth;
  }

  private synchronized int remaining(String id) {
    long minute = System.currentTimeMillis() / 60000;
    if (window != minute) {
      counts.clear();
      window = minute;
    }
    return 100 - counts.merge(id, 1, Integer::sum);
  }

  private static ResponseEntity<?> unauthorized() {
    return ResponseEntity.status(401).body(Map.of("error", "Unauthorized."));
  }

  public record Content(String body) {}

  @PostMapping(value = "/project/{target}/comments", consumes = MediaType.APPLICATION_JSON_VALUE)
  public ResponseEntity<?> create(
      HttpServletRequest request,
      @PathVariable("target") String target,
      @RequestBody Content content) {
    var user = auth.current(request);
    if (user == null) return unauthorized();
    var id = user.profile().id();
    int left = remaining(id);
    if (left < 0) return ResponseEntity.status(429).header("RateLimit-Remaining", "0").build();
    if (content.body() == null || content.body().isBlank())
      return ResponseEntity.badRequest().build();
    var c = new Comment(UUID.randomUUID().toString(), id, "project", target, content.body());
    store.insert(c);
    return ResponseEntity.status(201).header("RateLimit-Remaining", Integer.toString(left)).body(c);
  }

  @GetMapping("/project/{target}/comments/count")
  public ResponseEntity<?> count(
      HttpServletRequest request, @PathVariable("target") String target) {
    if (auth.current(request) == null) return unauthorized();
    return ResponseEntity.ok(Map.of("count", store.count("project", target)));
  }

  @GetMapping("/comments/{id}")
  public ResponseEntity<?> read(HttpServletRequest request, @PathVariable("id") String id) {
    if (auth.current(request) == null) return unauthorized();
    return ResponseEntity.of(store.comment(id));
  }

  @PutMapping(value = "/comments/{id}", consumes = MediaType.APPLICATION_JSON_VALUE)
  public ResponseEntity<?> edit(
      HttpServletRequest request, @PathVariable("id") String id, @RequestBody Content content) {
    var user = auth.current(request);
    if (user == null) return unauthorized();
    if (content.body() == null || content.body().isBlank())
      return ResponseEntity.badRequest().build();
    if (!store.edit(id, user.profile().id(), content.body()))
      return ResponseEntity.notFound().build();
    return ResponseEntity.of(store.comment(id));
  }

  @DeleteMapping("/comments/{id}")
  public ResponseEntity<?> remove(HttpServletRequest request, @PathVariable("id") String id) {
    var user = auth.current(request);
    if (user == null) return unauthorized();
    if (!store.delete(id, user.profile().id())) return ResponseEntity.notFound().build();
    return ResponseEntity.noContent().build();
  }
}
