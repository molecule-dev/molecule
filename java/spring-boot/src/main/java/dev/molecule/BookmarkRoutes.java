package dev.molecule;

import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.*;
import org.springframework.context.annotation.Bean;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/bookmarks")
@ConditionalOnProperty(name = "molecule.bookmarks", havingValue = "true")
public class BookmarkRoutes extends ResourceRoutes {
  private final Bookmarks bookmarks;

  @Bean
  @ConditionalOnMissingBean(Bookmarks.class)
  static Bookmarks bookmarks(BondRegistry registry) {
    if (registry.require("datastore", Database.Store.class) instanceof JdbcResourceStore jdbc)
      jdbc.installBookmarks();
    return new Bookmarks(new Database(registry), java.time.Clock.systemUTC());
  }

  public BookmarkRoutes(UserRoutes auth, Bookmarks bookmarks) {
    super(auth);
    this.bookmarks = bookmarks;
  }

  @PostMapping
  public ResponseEntity<?> create(
      HttpServletRequest req, @RequestBody(required = false) Object body) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    Bookmarks.Input input;
    try {
      input = Bookmarks.validate(body);
    } catch (IllegalArgumentException ex) {
      return invalid("bookmark", ex);
    }
    try {
      return ResponseEntity.status(201)
          .body(
              bookmarks.addBookmark(
                  user, input.resourceType(), input.resourceId(), input.folder()));
    } catch (Exception ex) {
      return failed("bookmark.error.createFailed", "Failed to add bookmark", ex);
    }
  }

  @GetMapping
  public ResponseEntity<?> list(HttpServletRequest req) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    int limit = Math.clamp(parameter(req.getParameter("limit"), 20), 1, 500);
    int offset = parameter(req.getParameter("offset"), 0);
    try {
      return ResponseEntity.ok(
          bookmarks.getBookmarks(
              user,
              new Bookmarks.Query(
                  req.getParameter("resourceType"), req.getParameter("folder"), limit, offset)));
    } catch (Exception ex) {
      return failed("bookmark.error.listFailed", "Failed to list bookmarks", ex);
    }
  }

  @GetMapping("/folders")
  public ResponseEntity<?> folders(HttpServletRequest req) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    try {
      return ResponseEntity.ok(Map.of("folders", bookmarks.getFolders(user)));
    } catch (Exception ex) {
      return failed("bookmark.error.foldersFailed", "Failed to list folders", ex);
    }
  }

  @GetMapping("/check/{kind}/{target}")
  public ResponseEntity<?> check(
      HttpServletRequest req,
      @PathVariable("kind") String kind,
      @PathVariable("target") String target) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    try {
      return ResponseEntity.ok(Map.of("bookmarked", bookmarks.isBookmarked(user, kind, target)));
    } catch (Exception ex) {
      return failed("bookmark.error.checkFailed", "Failed to check bookmark", ex);
    }
  }

  @DeleteMapping("/{kind}/{target}")
  public ResponseEntity<?> del(
      HttpServletRequest req,
      @PathVariable("kind") String kind,
      @PathVariable("target") String target) {
    String user = viewer(req);
    if (user == null) return unauthorized();
    try {
      bookmarks.removeBookmark(user, kind, target);
      return ResponseEntity.noContent().build();
    } catch (Exception ex) {
      return failed("bookmark.error.deleteFailed", "Failed to remove bookmark", ex);
    }
  }
}
