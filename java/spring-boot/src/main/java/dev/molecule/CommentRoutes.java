package dev.molecule;

import dev.molecule.Comments.*;
import jakarta.servlet.http.*;
import java.util.*;
import java.util.regex.Pattern;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.autoconfigure.condition.*;
import org.springframework.context.annotation.Bean;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;

@ConditionalOnProperty(name = "molecule.comments", havingValue = "true")
@RestController
@RequestMapping("/api")
public class CommentRoutes {
  private final Comments comments;
  private final UserRoutes auth;
  private final ResourceRateLimit createLimit, mutateLimit;

  @Bean
  @ConditionalOnMissingBean(Comments.class)
  static Comments commentService(BondRegistry registry, ObjectProvider<Profiles> profiles) {
    if (registry.require("datastore", Database.Store.class) instanceof JdbcResourceStore store)
      store.installComments();
    var shared =
        registry
            .get("resource-access-policies", ResourceAccessPolicies.class)
            .orElseGet(
                () -> {
                  var created = new ResourceAccessPolicies();
                  registry.bond("resource-access-policies", created);
                  return created;
                });
    return new Comments(
        new Database(registry), java.time.Clock.systemUTC(), profiles.getIfAvailable(), shared);
  }

  public CommentRoutes(Comments comments, UserRoutes auth, BondRegistry registry) {
    this.comments = comments;
    this.auth = auth;
    createLimit = new ResourceRateLimit(registry, "comment:create", null);
    mutateLimit = new ResourceRateLimit(registry, "comment:mutate", null);
  }

  private String viewer(HttpServletRequest request) {
    var account = auth.current(request);
    return account == null ? null : account.profile().id();
  }

  private static ResponseEntity<?> error(int code, String key, String message) {
    return ResponseEntity.status(code).body(Map.of("error", message, "errorKey", key));
  }

  private static ResponseEntity<?> missing() {
    return error(404, "resource.error.notFound", "Not found.");
  }

  private static ResponseEntity<?> invalidResource() {
    return error(400, "comment.error.missingResource", "Resource type and ID are required");
  }

  private static boolean valid(String kind, String target) {
    return kind.matches("[a-zA-Z][a-zA-Z0-9_-]{0,63}") && !target.isBlank();
  }

  private ResponseEntity<?> authorize(
      HttpServletRequest req, HttpServletResponse res, String user, String scope) {
    var result =
        (scope.equals("create") ? createLimit : mutateLimit).check(req.getRemoteAddr(), user);
    result.headers().forEach(res::setHeader);
    if (!result.proceed()) return ResponseEntity.status(result.status()).body(result.body());
    return user == null ? error(401, "resource.error.unauthorized", "Unauthorized.") : null;
  }

  private static ResponseEntity<?> validation(IllegalArgumentException ex) {
    return error(400, "comment.error.validationFailed", ex.getMessage());
  }

  @PostMapping("/{kind}/{target}/comments")
  public ResponseEntity<?> create(
      HttpServletRequest req,
      HttpServletResponse res,
      @PathVariable("kind") String kind,
      @PathVariable("target") String target,
      @RequestBody(required = false) Object body)
      throws Exception {
    var user = viewer(req);
    var denial = authorize(req, res, user, "create");
    if (denial != null) return denial;
    if (!valid(kind, target)) return invalidResource();
    Input input;
    try {
      input = Comments.validate(body, true);
    } catch (IllegalArgumentException ex) {
      return validation(ex);
    }
    try {
      return ResponseEntity.status(201)
          .body(comments.createComment(kind, target.strip(), user, input));
    } catch (Denied denied) {
      return missing();
    }
  }

  private static final Pattern INTEGER = Pattern.compile("^[+-]?[0-9]+");

  private static int parameter(String value, int fallback, int min, int max) {
    var m = INTEGER.matcher(Objects.toString(value, "").stripLeading());
    if (!m.find()) return fallback;
    try {
      return Math.clamp(Long.parseLong(m.group()), min, max);
    } catch (NumberFormatException overflow) {
      return m.group().startsWith("-") ? min : max;
    }
  }

  private static int limit(HttpServletRequest request) {
    return parameter(request.getParameter("limit"), 20, 1, 100);
  }

  private static int offset(HttpServletRequest request) {
    return parameter(request.getParameter("offset"), 0, 0, Integer.MAX_VALUE);
  }

  @GetMapping("/{kind}/{target}/comments")
  public ResponseEntity<?> list(
      HttpServletRequest req,
      @PathVariable("kind") String kind,
      @PathVariable("target") String target)
      throws Exception {
    if (!valid(kind, target)) return invalidResource();
    if (!comments.canAccessCommentResource(kind, target.strip(), "read", viewer(req)))
      return missing();
    return ResponseEntity.ok(
        comments.getCommentsByResource(
            kind, target.strip(), limit(req), offset(req), req.getParameter("order")));
  }

  @GetMapping("/{kind}/{target}/comments/count")
  public ResponseEntity<?> count(
      HttpServletRequest req,
      @PathVariable("kind") String kind,
      @PathVariable("target") String target)
      throws Exception {
    if (!valid(kind, target)) return invalidResource();
    if (!comments.canAccessCommentResource(kind, target.strip(), "read", viewer(req)))
      return missing();
    return ResponseEntity.ok(Map.of("count", comments.getCommentCount(kind, target.strip())));
  }

  private Optional<Map<String, Object>> visible(String id, String user) throws Exception {
    return comments
        .getCommentById(id)
        .filter(
            c ->
                comments.canAccessCommentResource(
                    (String) c.get("resourceType"), (String) c.get("resourceId"), "read", user));
  }

  @GetMapping("/comments/{id}")
  public ResponseEntity<?> read(HttpServletRequest req, @PathVariable("id") String id)
      throws Exception {
    var row = visible(id, viewer(req));
    return row.isPresent() ? ResponseEntity.ok(row.get()) : missing();
  }

  @GetMapping("/comments/{id}/replies")
  public ResponseEntity<?> replies(HttpServletRequest req, @PathVariable("id") String id)
      throws Exception {
    if (visible(id, viewer(req)).isEmpty()) return missing();
    return ResponseEntity.ok(
        comments.getReplies(id, limit(req), offset(req), req.getParameter("order")));
  }

  @PutMapping("/comments/{id}")
  public ResponseEntity<?> edit(
      HttpServletRequest req,
      HttpServletResponse res,
      @PathVariable("id") String id,
      @RequestBody(required = false) Object body)
      throws Exception {
    var user = viewer(req);
    var denial = authorize(req, res, user, "mutate");
    if (denial != null) return denial;
    Input input;
    try {
      input = Comments.validate(body, false);
    } catch (IllegalArgumentException ex) {
      return validation(ex);
    }
    var found = visible(id, user);
    if (found.isEmpty()) return missing();
    if (!user.equals(found.get().get("userId")))
      return error(403, "comment.error.forbidden", "Only the comment author can edit this comment");
    var row = comments.updateComment(id, user, input.body());
    return row.isPresent() ? ResponseEntity.ok(row.get()) : missing();
  }

  @DeleteMapping("/comments/{id}")
  public ResponseEntity<?> delete(
      HttpServletRequest req, HttpServletResponse res, @PathVariable("id") String id)
      throws Exception {
    var user = viewer(req);
    var denial = authorize(req, res, user, "mutate");
    if (denial != null) return denial;
    var existing = visible(id, user);
    if (existing.isEmpty()) return missing();
    var row = existing.get();
    if (!user.equals(row.get("userId"))
        && !comments.canAccessCommentResource(
            (String) row.get("resourceType"), (String) row.get("resourceId"), "moderate", user))
      return error(
          403,
          "comment.error.forbidden",
          "Only the comment author or resource owner can delete this comment");
    return comments.deleteComment(id, user) ? ResponseEntity.noContent().build() : missing();
  }
}
