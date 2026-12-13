package dev.molecule;

import jakarta.servlet.http.HttpServletRequest;
import java.sql.SQLException;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.*;
import org.springframework.context.annotation.Bean;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/tasks")
@ConditionalOnProperty(name = "molecule.tasks", havingValue = "true")
public class TaskRoutes extends ResourceRoutes {
  private final Tasks tasks;

  @Bean
  @ConditionalOnMissingBean(Tasks.class)
  static Tasks tasks(BondRegistry registry) {
    if (registry.require("datastore", Database.Store.class) instanceof JdbcResourceStore jdbc)
      jdbc.installTasks();
    return new Tasks(new Database(registry), java.time.Clock.systemUTC());
  }

  public TaskRoutes(UserRoutes users, Tasks tasks) {
    super(users);
    this.tasks = tasks;
  }

  @ExceptionHandler(ValidationMiddleware.Invalid.class)
  public ResponseEntity<?> invalid(ValidationMiddleware.Invalid ex) {
    return ResponseEntity.badRequest()
        .body(Map.of("error", "Validation failed", "errors", ex.issues()));
  }

  private ResponseEntity<?> notFound() {
    return ResponseEntity.status(404).body(Map.of("error", "Task not found"));
  }

  @Override
  protected ResponseEntity<?> unauthorized() {
    return ResponseEntity.status(401).body(Map.of("error", "Unauthorized."));
  }

  private ResponseEntity<?> display(Optional<Tasks.Task> task) {
    return task.isEmpty() ? notFound() : ResponseEntity.ok(task.get());
  }

  @PostMapping({"", "/"})
  public ResponseEntity<?> create(
      HttpServletRequest req, @RequestBody(required = false) Object body) throws SQLException {
    var values = TaskValidation.body(body, false);
    String user = viewer(req);
    return user == null
        ? unauthorized()
        : ResponseEntity.status(201).body(tasks.createTaskForOwner(user, values));
  }

  @GetMapping({"", "/"})
  public ResponseEntity<?> list(HttpServletRequest req, @RequestParam Map<String, String> params)
      throws SQLException {
    var query = TaskValidation.query(params);
    String user = viewer(req);
    return user == null ? unauthorized() : ResponseEntity.ok(tasks.listTasksForOwner(user, query));
  }

  @GetMapping("/{id}")
  public ResponseEntity<?> read(HttpServletRequest req, @PathVariable("id") String id)
      throws SQLException {
    String user = viewer(req);
    return user == null ? unauthorized() : display(tasks.getTaskForOwner(id, user));
  }

  @PutMapping("/{id}")
  public ResponseEntity<?> update(
      HttpServletRequest req,
      @PathVariable("id") String id,
      @RequestBody(required = false) Object body)
      throws SQLException {
    var values = TaskValidation.body(body, true);
    String user = viewer(req);
    return user == null ? unauthorized() : display(tasks.updateTaskForOwner(id, user, values));
  }

  @PostMapping("/reorder")
  public ResponseEntity<?> reorder(
      HttpServletRequest req, @RequestBody(required = false) Object body) throws SQLException {
    var items = TaskValidation.reorder(body);
    String user = viewer(req);
    return user == null
        ? unauthorized()
        : ResponseEntity.ok(Map.of("updated", tasks.reorderTasksForOwner(user, items)));
  }

  @DeleteMapping("/{id}")
  public ResponseEntity<?> delete(HttpServletRequest req, @PathVariable("id") String id)
      throws SQLException {
    String user = viewer(req);
    if (user == null) return unauthorized();
    return tasks.deleteTaskForOwner(id, user) ? ResponseEntity.noContent().build() : notFound();
  }
}
