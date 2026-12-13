package dev.molecule;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.molecule.Database.*;
import java.sql.SQLException;
import java.time.*;
import java.util.*;

public final class Addresses {
  public record Address(
      String id,
      String userId,
      String label,
      String recipientName,
      String line1,
      String line2,
      String city,
      String region,
      String postalCode,
      String countryIso,
      String phone,
      boolean isDefaultShipping,
      boolean isDefaultBilling,
      String createdAt,
      String updatedAt) {}

  public enum Kind {
    shipping("isDefaultShipping"),
    billing("isDefaultBilling");
    final String field;

    Kind(String field) {
      this.field = field;
    }
  }

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final String TABLE = "addresses";
  private final Database db;
  private final Clock clock;

  public Addresses(Database db, Clock clock) {
    this.db = db;
    this.clock = clock;
  }

  private static Address decode(Map<String, Object> row) {
    return JSON.convertValue(row, Address.class);
  }

  public static Kind kind(Object body) {
    var field = ResourceFields.object(body).get("kind");
    if ("shipping".equals(field)) return Kind.shipping;
    if ("billing".equals(field)) return Kind.billing;
    throw new IllegalArgumentException(
        "kind: Invalid option: expected one of \"shipping\"|\"billing\"");
  }

  public static Map<String, Object> validate(Object body, boolean patch) {
    var fields = ResourceFields.object(body);
    var issues = new ArrayList<String>();
    var values = new LinkedHashMap<String, Object>();
    for (var key :
        List.of(
            "label",
            "recipientName",
            "line1",
            "line2",
            "city",
            "region",
            "postalCode",
            "countryIso",
            "phone")) {
      if (!fields.containsKey(key)) {
        if (patch) continue;
        if (Set.of("label", "line2", "region", "phone").contains(key)) {
          values.put(key, null);
          continue;
        }
      }
      if (key.equals("countryIso")) {
        if (fields.get(key) instanceof String code) {
          if (code.length() != 2)
            issues.add(
                "countryIso: Too "
                    + (code.length() < 2 ? "small" : "big")
                    + ": expected string to have exactly 2 characters");
          if (!code.matches("[A-Za-z]{2}"))
            issues.add("countryIso: Invalid string: must match pattern /^[A-Za-z]{2}$/");
          values.put(key, code.toUpperCase(Locale.ROOT));
        } else
          issues.add(
              "countryIso: Invalid input: expected string, received "
                  + (fields.containsKey(key)
                      ? ValidationMiddleware.type(fields.get(key))
                      : "undefined"));
      } else {
        int max =
            switch (key) {
              case "phone" -> 64;
              case "postalCode" -> 32;
              case "label" -> 100;
              default -> 255;
            };
        values.put(key, ResourceFields.string(fields, key, max, issues, false));
      }
    }
    for (var k : Kind.values()) {
      if (!fields.containsKey(k.field)) {
        if (!patch) values.put(k.field, false);
      } else if (fields.get(k.field) instanceof Boolean v) values.put(k.field, v);
      else
        issues.add(
            k.field
                + ": Invalid input: expected boolean, received "
                + ValidationMiddleware.type(fields.get(k.field)));
    }
    ResourceFields.check(issues);
    return values;
  }

  private static Where owner(String user) {
    return new Where("userId", "=", Objects.requireNonNull(user));
  }

  private void clear(String user, String except, Map<String, Object> values) throws SQLException {
    for (var kind : Kind.values())
      if (Boolean.TRUE.equals(values.get(kind.field))) {
        var where = new ArrayList<>(List.of(owner(user), new Where(kind.field, "=", true)));
        if (except != null) where.add(new Where("id", "!=", except));
        db.updateMany(TABLE, where, Map.of(kind.field, false));
      }
  }

  public Address createAddress(String user, Object input) throws Exception {
    var values = validate(input, false);
    return db.withTransaction(
        () -> {
          clear(user, null, values);
          var row = ResourceFields.row(List.of(owner(user)), clock);
          row.putAll(values);
          return decode(db.create(TABLE, row).data());
        });
  }

  public List<Address> listAddresses(String user) throws SQLException {
    return db
        .findMany(
            TABLE,
            new Options(
                List.of(owner(user)),
                List.of(
                    new OrderBy("isDefaultShipping", "desc"),
                    new OrderBy("isDefaultBilling", "desc"),
                    new OrderBy("createdAt", "desc")),
                null,
                null,
                null))
        .stream()
        .map(Addresses::decode)
        .toList();
  }

  public Optional<Address> getAddress(String user, String id) throws SQLException {
    return db.findOne(TABLE, List.of(owner(user), new Where("id", "=", id))).map(Addresses::decode);
  }

  public Optional<Address> updateAddress(String user, String id, Object input) throws Exception {
    var values = validate(input, true);
    return db.withTransaction(
        () -> {
          var existing = getAddress(user, id);
          if (existing.isEmpty()) return Optional.empty();
          clear(user, id, values);
          if (values.isEmpty()) return existing;
          return Optional.ofNullable(db.updateById(TABLE, id, values).data())
              .map(Addresses::decode);
        });
  }

  public boolean setDefault(String user, String id, Kind kind) throws Exception {
    return updateAddress(user, id, Map.of(kind.field, true)).isPresent();
  }

  public boolean deleteAddress(String user, String id) throws Exception {
    return db.withTransaction(
        () -> getAddress(user, id).isPresent() && db.deleteById(TABLE, id).affected() > 0);
  }

  public long countAddresses(String user) throws SQLException {
    return db.count(TABLE, List.of(owner(user)));
  }

  public Optional<Address> getDefaultAddress(String user, Kind kind) throws SQLException {
    return db.findOne(TABLE, List.of(owner(user), new Where(kind.field, "=", true)))
        .map(Addresses::decode);
  }
}
