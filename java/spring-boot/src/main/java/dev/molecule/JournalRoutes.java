package dev.molecule;

import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.*;
import org.springframework.context.annotation.Bean;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/journal")
@ConditionalOnProperty(name = "molecule.journal", havingValue = "true")
public class JournalRoutes extends ResourceRoutes {
  private final Journal entries;

  @Bean
  @ConditionalOnMissingBean(Journal.class)
  static Journal journal(BondRegistry registry) {
    if (registry.require("datastore", Database.Store.class) instanceof JdbcResourceStore jdbc)
      jdbc.installJournal();
    return new Journal(registry, java.time.Clock.systemUTC());
  }

  public JournalRoutes(UserRoutes users, Journal entries) {
    super(users);
    this.entries = entries;
  }

  @FunctionalInterface
  private interface Action {
    ResponseEntity<?> apply(String user) throws Exception;
  }

  private ResponseEntity<?> handle(HttpServletRequest request, Action action) {
    String user = viewer(request);
    if (user == null) return ResponseEntity.status(401).body(Map.of("error", "Unauthorized"));
    try {
      return action.apply(user);
    } catch (Exception ex) {
      System.getLogger(getClass().getName())
          .log(
              System.Logger.Level.ERROR,
              "Journal request failed (" + ex.getClass().getSimpleName() + ")");
      return ResponseEntity.status(500).body(Map.of("error", "Internal server error"));
    }
  }

  @ExceptionHandler(ValidationMiddleware.Invalid.class)
  public ResponseEntity<?> invalid(ValidationMiddleware.Invalid ex) {
    return ResponseEntity.badRequest()
        .body(Map.of("error", "Validation failed", "errors", ex.issues()));
  }

  private ResponseEntity<?> notFound() {
    return ResponseEntity.status(404).body(Map.of("error", "Journal entry not found"));
  }

  private ResponseEntity<?> display(Optional<Journal.Entry> row) {
    return row.isEmpty() ? notFound() : ResponseEntity.ok(row.get());
  }

  @PostMapping("/entries")
  public ResponseEntity<?> create(
      HttpServletRequest req, @RequestBody(required = false) Object body) {
    var values = JournalValidation.parse(body, false);
    return handle(
        req, user -> ResponseEntity.status(201).body(entries.createEntryForOwner(user, values)));
  }

  private static int limit(String raw) {
    if (raw == null) return 100;
    if (raw.isBlank()) return 1;
    try {
      double value = Double.parseDouble(raw);
      return Double.isFinite(value) ? Math.clamp((int) value, 1, 200) : 100;
    } catch (NumberFormatException notNumeric) {
      return 100;
    }
  }

  @GetMapping("/entries")
  public ResponseEntity<?> list(HttpServletRequest req) {
    return handle(
        req,
        user ->
            ResponseEntity.ok(entries.listEntriesForOwner(user, limit(req.getParameter("limit")))));
  }

  @GetMapping("/entries/{id}")
  public ResponseEntity<?> read(HttpServletRequest req, @PathVariable("id") String id) {
    return handle(req, user -> display(entries.getEntryForOwner(user, id)));
  }

  @PutMapping("/entries/{id}")
  public ResponseEntity<?> update(
      HttpServletRequest req,
      @PathVariable("id") String id,
      @RequestBody(required = false) Object body) {
    var values = JournalValidation.parse(body, true);
    return handle(req, user -> display(entries.updateEntryForOwner(user, id, values)));
  }

  @GetMapping("/streak")
  public ResponseEntity<?> streak(HttpServletRequest req) {
    return handle(req, user -> ResponseEntity.ok(Map.of("streak", entries.computeStreak(user))));
  }

  @DeleteMapping("/entries/{id}")
  public ResponseEntity<?> delete(HttpServletRequest req, @PathVariable("id") String id) {
    return handle(
        req,
        user ->
            entries.deleteEntryForOwner(user, id)
                ? ResponseEntity.noContent().build()
                : notFound());
  }

  @GetMapping("/export/{format}")
  public ResponseEntity<?> export(HttpServletRequest req, @PathVariable("format") String raw) {
    return handle(
        req,
        user -> {
          var format = raw.toLowerCase(Locale.ROOT);
          if (!Set.of("csv", "txt", "json").contains(format))
            return ResponseEntity.badRequest().body(Map.of("error", "Unsupported export format."));
          var file = entries.formatExport(entries.exportEntries(user, 10000), format);
          var day = java.time.LocalDate.now(java.time.ZoneOffset.UTC);
          return ResponseEntity.ok()
              .header(
                  HttpHeaders.CONTENT_DISPOSITION,
                  "attachment; filename=\"journal-" + day + "." + format + "\"")
              .header(HttpHeaders.CONTENT_TYPE, file.contentType())
              .body(file.body().getBytes(java.nio.charset.StandardCharsets.UTF_8));
        });
  }
}
