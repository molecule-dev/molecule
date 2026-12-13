package dev.molecule;

import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.*;
import org.springframework.context.annotation.Bean;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/addresses")
@ConditionalOnProperty(name = "molecule.addresses", havingValue = "true")
public class AddressRoutes extends ResourceRoutes {
  private final Addresses addresses;

  @Bean
  @ConditionalOnMissingBean(Addresses.class)
  static Addresses addresses(BondRegistry registry) {
    if (registry.require("datastore", Database.Store.class) instanceof JdbcResourceStore jdbc)
      jdbc.installAddresses();
    return new Addresses(new Database(registry), java.time.Clock.systemUTC());
  }

  public AddressRoutes(UserRoutes users, Addresses addresses) {
    super(users);
    this.addresses = addresses;
  }

  @FunctionalInterface
  private interface Action {
    ResponseEntity<?> apply(String user) throws Exception;
  }

  private ResponseEntity<?> handle(HttpServletRequest request, String operation, Action action) {
    String user = viewer(request);
    if (user == null) return unauthorized();
    try {
      return action.apply(user);
    } catch (IllegalArgumentException ex) {
      return invalid("address", ex);
    } catch (Exception ex) {
      String detail =
          switch (operation) {
            case "list" -> "list addresses";
            case "setDefault" -> "set default address";
            default -> operation + " address";
          };
      return failed("address.error." + operation + "Failed", "Failed to " + detail, ex);
    }
  }

  private ResponseEntity<?> notFound() {
    return ResponseEntity.status(404)
        .body(Map.of("error", "Address not found", "errorKey", "address.error.notFound"));
  }

  private ResponseEntity<?> display(Optional<Addresses.Address> address) {
    return address.isEmpty() ? notFound() : ResponseEntity.ok(address.get());
  }

  @PostMapping
  public ResponseEntity<?> create(
      HttpServletRequest req, @RequestBody(required = false) Object body) {
    return handle(
        req,
        "create",
        user -> ResponseEntity.status(201).body(addresses.createAddress(user, body)));
  }

  @GetMapping
  public ResponseEntity<?> list(HttpServletRequest req) {
    return handle(
        req, "list", user -> ResponseEntity.ok(Map.of("data", addresses.listAddresses(user))));
  }

  @GetMapping("/{id}")
  public ResponseEntity<?> read(HttpServletRequest req, @PathVariable("id") String id) {
    return handle(req, "read", user -> display(addresses.getAddress(user, id)));
  }

  @PatchMapping("/{id}")
  public ResponseEntity<?> update(
      HttpServletRequest req,
      @PathVariable("id") String id,
      @RequestBody(required = false) Object body) {
    return handle(req, "update", user -> display(addresses.updateAddress(user, id, body)));
  }

  @PostMapping("/{id}/default")
  public ResponseEntity<?> setDefault(
      HttpServletRequest req,
      @PathVariable("id") String id,
      @RequestBody(required = false) Object body) {
    return handle(
        req,
        "setDefault",
        user ->
            addresses.setDefault(user, id, Addresses.kind(body))
                ? ResponseEntity.noContent().build()
                : notFound());
  }

  @DeleteMapping("/{id}")
  public ResponseEntity<?> delete(HttpServletRequest req, @PathVariable("id") String id) {
    return handle(
        req,
        "delete",
        user ->
            addresses.deleteAddress(user, id) ? ResponseEntity.noContent().build() : notFound());
  }
}
