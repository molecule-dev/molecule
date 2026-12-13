package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.io.InputStream;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.sql.SQLException;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.*;

/**
 * Catalog, commerce, billing, and hospitality resources: ai-models, cart, order, product,
 * inventory, invoice, payment, payment-method, booking, property, room-type.
 */
public final class CatalogAndCommerceResources {
  private static final ObjectMapper JSON = new ObjectMapper();

  private CatalogAndCommerceResources() {}

  // ---- @molecule/api-resource-ai-models ----
  public static final class AiModels {
    private static volatile List<JsonNode> cachedModels;

    public static List<JsonNode> models() {
      if (cachedModels == null) {
        try (InputStream in = AiModels.class.getResourceAsStream("/dev/molecule/ai-models.json")) {
          if (in == null) return List.of();
          JsonNode root = JSON.readTree(in);
          var list = new ArrayList<JsonNode>();
          JsonNode arr = root.isArray() ? root : root.path("models");
          arr.forEach(list::add);
          cachedModels = List.copyOf(list);
        } catch (IOException e) {
          throw new IllegalStateException("Failed to load ai-models.json", e);
        }
      }
      return cachedModels;
    }

    public static List<String> modelIds() {
      return models().stream().map(m -> m.path("id").asText()).toList();
    }

    public static Optional<JsonNode> getModel(String id) {
      if (id == null) return Optional.empty();
      return models().stream().filter(m -> id.equals(m.path("id").asText())).findFirst();
    }

    public static List<JsonNode> getModelsByProvider(String provider) {
      if (provider == null) return List.of();
      return models().stream().filter(m -> provider.equals(m.path("provider").asText())).toList();
    }

    public static List<JsonNode> getAvailableModels() {
      return models().stream().filter(AiModels::isSelectableModel).toList();
    }

    public static boolean isSelectableModel(JsonNode model) {
      return model != null && !model.path("deprecated").asBoolean(false);
    }
  }

  // ---- @molecule/api-resource-cart ----
  public static final class Cart {
    public record Item(String id, String productId, String name, BigDecimal price, int quantity) {}

    public record Summary(
        List<Item> items,
        BigDecimal subtotal,
        BigDecimal discount,
        BigDecimal tax,
        BigDecimal total) {}

    public static BigDecimal computeSubtotal(List<Item> items) {
      BigDecimal sum = BigDecimal.ZERO;
      for (var item : items) {
        sum = sum.add(item.price().multiply(BigDecimal.valueOf(item.quantity())));
      }
      return sum.setScale(2, RoundingMode.HALF_UP);
    }

    public static BigDecimal computeDiscount(BigDecimal subtotal, String type, BigDecimal value) {
      if (value == null || value.signum() <= 0 || subtotal.signum() <= 0)
        return BigDecimal.ZERO.setScale(2, RoundingMode.HALF_UP);
      BigDecimal disc =
          "percentage".equals(type)
              ? subtotal.multiply(value).divide(BigDecimal.valueOf(100), 4, RoundingMode.HALF_UP)
              : value;
      return disc.min(subtotal).setScale(2, RoundingMode.HALF_UP);
    }

    public static BigDecimal computeTax(BigDecimal taxable, BigDecimal rate) {
      if (rate == null || rate.signum() <= 0 || taxable.signum() <= 0)
        return BigDecimal.ZERO.setScale(2, RoundingMode.HALF_UP);
      return taxable.multiply(rate).setScale(2, RoundingMode.HALF_UP);
    }

    public static Summary summarize(
        List<Item> items, String discountType, BigDecimal discountValue, BigDecimal taxRate) {
      BigDecimal sub = computeSubtotal(items);
      BigDecimal disc = computeDiscount(sub, discountType, discountValue);
      BigDecimal taxable = sub.subtract(disc).max(BigDecimal.ZERO);
      BigDecimal tax = computeTax(taxable, taxRate);
      return new Summary(
          List.copyOf(items), sub, disc, tax, taxable.add(tax).setScale(2, RoundingMode.HALF_UP));
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS cart_items (id TEXT PRIMARY KEY, \"cartId\" TEXT NOT NULL, \"productId\" TEXT NOT NULL, name TEXT NOT NULL, price REAL NOT NULL, quantity INTEGER NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> addItem(
        Database.Store store, String cartId, String productId, String name, double price, int qty)
        throws SQLException {
      if (qty <= 0) throw new IllegalArgumentException("Quantity must be positive");
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("cartId", cartId);
      row.put("productId", productId);
      row.put("name", name);
      row.put("price", price);
      row.put("quantity", qty);
      row.put("createdAt", Instant.now().toString());
      store.create("cart_items", row);
      return row;
    }

    public static List<Item> getCart(Database.Store store, String cartId) throws SQLException {
      var rows =
          store.findMany(
              "cart_items",
              new Database.Options(
                  List.of(new Database.Where("cartId", "=", cartId)), null, null, null, null));
      var out = new ArrayList<Item>();
      for (var r : rows) {
        out.add(
            new Item(
                String.valueOf(r.get("id")),
                String.valueOf(r.get("productId")),
                String.valueOf(r.get("name")),
                BigDecimal.valueOf(((Number) r.get("price")).doubleValue()),
                ((Number) r.get("quantity")).intValue()));
      }
      return out;
    }
  }

  // ---- @molecule/api-resource-order ----
  public static final class Orders {
    public static final List<String> ORDER_STATUSES =
        List.of(
            "pending", "confirmed", "processing", "shipped", "delivered", "cancelled", "refunded");
    public static final Map<String, List<String>> STATUS_TRANSITIONS =
        Map.of(
            "pending", List.of("confirmed", "cancelled"),
            "confirmed", List.of("processing", "cancelled"),
            "processing", List.of("shipped", "cancelled"),
            "shipped", List.of("delivered"),
            "delivered", List.of("refunded"),
            "cancelled", List.of(),
            "refunded", List.of());
    public static final Map<String, List<String>> BUYER_ALLOWED_TRANSITIONS =
        Map.of(
            "pending", List.of("cancelled"),
            "confirmed", List.of(),
            "processing", List.of(),
            "shipped", List.of(),
            "delivered", List.of(),
            "cancelled", List.of(),
            "refunded", List.of());
    public static final List<String> MERCHANT_STATES =
        List.of("confirmed", "processing", "shipped", "delivered", "refunded");

    public static boolean canTransition(String from, String to, boolean merchant) {
      var allowed =
          (merchant ? STATUS_TRANSITIONS : BUYER_ALLOWED_TRANSITIONS).getOrDefault(from, List.of());
      return allowed.contains(to);
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, \"userId\" TEXT NOT NULL, status TEXT NOT NULL, total REAL NOT NULL, \"createdAt\" TEXT NOT NULL, \"updatedAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> create(Database.Store store, String userId, double total)
        throws SQLException {
      String now = Instant.now().toString();
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("userId", userId);
      row.put("status", "pending");
      row.put("total", total);
      row.put("createdAt", now);
      row.put("updatedAt", now);
      store.create("orders", row);
      return row;
    }

    public static Map<String, Object> transition(
        Database.Store store, String id, String nextStatus, boolean merchant) throws SQLException {
      var found =
          store
              .findById("orders", id)
              .orElseThrow(() -> new IllegalArgumentException("Order not found"));
      String cur = String.valueOf(found.get("status"));
      if (!canTransition(cur, nextStatus, merchant)) {
        throw new IllegalStateException(
            "Cannot transition order from " + cur + " to " + nextStatus);
      }
      store.updateById(
          "orders", id, Map.of("status", nextStatus, "updatedAt", Instant.now().toString()));
      return store.findById("orders", id).orElseThrow();
    }
  }

  // ---- @molecule/api-resource-product ----
  public static final class Products {
    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL, price REAL NOT NULL, \"createdAt\" TEXT NOT NULL, \"updatedAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS product_variants (id TEXT PRIMARY KEY, \"productId\" TEXT NOT NULL, sku TEXT NOT NULL, price REAL NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> create(
        Database.Store store, String name, String slug, double price) throws SQLException {
      String now = Instant.now().toString();
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("name", name);
      row.put("slug", slug);
      row.put("price", price);
      row.put("createdAt", now);
      row.put("updatedAt", now);
      store.create("products", row);
      return row;
    }

    public static Map<String, Object> createVariant(
        Database.Store store, String productId, String sku, double price) throws SQLException {
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("productId", productId);
      row.put("sku", sku);
      row.put("price", price);
      row.put("createdAt", Instant.now().toString());
      store.create("product_variants", row);
      return row;
    }
  }

  // ---- @molecule/api-resource-inventory ----
  public static final class Inventory {
    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS inventory_stock (id TEXT PRIMARY KEY, sku TEXT UNIQUE NOT NULL, available INTEGER NOT NULL, reserved INTEGER NOT NULL, threshold INTEGER NOT NULL, \"updatedAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS inventory_movements (id TEXT PRIMARY KEY, sku TEXT NOT NULL, delta INTEGER NOT NULL, reason TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> setStock(
        Database.Store store, String sku, int available, int threshold) throws SQLException {
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("sku", sku);
      row.put("available", available);
      row.put("reserved", 0);
      row.put("threshold", threshold);
      row.put("updatedAt", Instant.now().toString());
      store.create("inventory_stock", row);
      return row;
    }

    public static Map<String, Object> reserve(Database.Store store, String sku, int qty)
        throws SQLException {
      var stock =
          store
              .findOne("inventory_stock", List.of(new Database.Where("sku", "=", sku)))
              .orElseThrow(() -> new IllegalArgumentException("SKU not found: " + sku));
      int avail = ((Number) stock.get("available")).intValue();
      int res = ((Number) stock.get("reserved")).intValue();
      if (qty <= 0 || qty > avail) throw new IllegalStateException("Insufficient stock");
      String id = String.valueOf(stock.get("id"));
      store.updateById(
          "inventory_stock",
          id,
          Map.of(
              "available",
              avail - qty,
              "reserved",
              res + qty,
              "updatedAt",
              Instant.now().toString()));
      store.create(
          "inventory_movements",
          Map.of(
              "id",
              UUID.randomUUID().toString(),
              "sku",
              sku,
              "delta",
              -qty,
              "reason",
              "reserve",
              "createdAt",
              Instant.now().toString()));
      return store.findById("inventory_stock", id).orElseThrow();
    }

    public static List<Map<String, Object>> lowStockAlerts(Database.Store store)
        throws SQLException {
      return store.findMany("inventory_stock", null).stream()
          .filter(
              r ->
                  ((Number) r.get("available")).intValue()
                      <= ((Number) r.get("threshold")).intValue())
          .toList();
    }
  }

  // ---- @molecule/api-resource-invoice ----
  public static final class Invoices {
    public static final List<String> INVOICE_STATUSES =
        List.of("draft", "sent", "partial", "paid", "overdue", "void");

    public record LineItem(String description, BigDecimal quantity, BigDecimal unitPrice) {}

    public record Totals(
        BigDecimal subtotal, BigDecimal taxAmount, BigDecimal total, BigDecimal balanceDue) {}

    public static Totals computeTotals(
        List<LineItem> items, BigDecimal taxPercent, BigDecimal amountPaid) {
      BigDecimal sub = BigDecimal.ZERO;
      for (var item : items) {
        sub = sub.add(item.quantity().multiply(item.unitPrice()));
      }
      sub = sub.setScale(2, RoundingMode.HALF_UP);
      BigDecimal tax =
          taxPercent == null || taxPercent.signum() <= 0
              ? BigDecimal.ZERO.setScale(2, RoundingMode.HALF_UP)
              : sub.multiply(taxPercent).divide(BigDecimal.valueOf(100), 2, RoundingMode.HALF_UP);
      BigDecimal total = sub.add(tax).setScale(2, RoundingMode.HALF_UP);
      BigDecimal paid = amountPaid == null ? BigDecimal.ZERO : amountPaid;
      BigDecimal due = total.subtract(paid).max(BigDecimal.ZERO).setScale(2, RoundingMode.HALF_UP);
      return new Totals(sub, tax, total, due);
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, \"userId\" TEXT NOT NULL, status TEXT NOT NULL, total REAL NOT NULL, \"amountPaid\" REAL NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> recordPayment(Database.Store store, String id, double amount)
        throws SQLException {
      var inv = store.findById("invoices", id).orElseThrow();
      double total = ((Number) inv.get("total")).doubleValue();
      double paid = ((Number) inv.get("amountPaid")).doubleValue() + amount;
      String status =
          paid >= total ? "paid" : (paid > 0 ? "partial" : String.valueOf(inv.get("status")));
      store.updateById("invoices", id, Map.of("amountPaid", paid, "status", status));
      return store.findById("invoices", id).orElseThrow();
    }
  }

  // ---- @molecule/api-resource-payment & @molecule/api-resource-payment-method ----
  public static final class PaymentRecords {
    public static final String PAYMENTS_TABLE = "payments";
    public static final String PAYMENT_METHODS_TABLE = "payment_methods";

    public static long getPeriodTime(String period) {
      return switch (period) {
        case "monthly", "month" -> 30L * 24 * 60 * 60 * 1000;
        case "yearly", "year" -> 365L * 24 * 60 * 60 * 1000;
        default -> throw new IllegalArgumentException("Unknown billing period: " + period);
      };
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS payments (id TEXT PRIMARY KEY, \"userId\" TEXT NOT NULL, provider TEXT NOT NULL, \"transactionId\" TEXT UNIQUE NOT NULL, \"planKey\" TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS payment_methods (id TEXT PRIMARY KEY, \"userId\" TEXT NOT NULL, brand TEXT NOT NULL, last4 TEXT NOT NULL, \"isDefault\" INTEGER NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> attachPaymentMethod(
        Database.Store store, String userId, String brand, String last4, boolean isDefault)
        throws SQLException {
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("userId", userId);
      row.put("brand", brand);
      row.put("last4", last4);
      row.put("isDefault", isDefault ? 1 : 0);
      row.put("createdAt", Instant.now().toString());
      store.create(PAYMENT_METHODS_TABLE, row);
      return row;
    }
  }

  // ---- @molecule/api-resource-booking ----
  public static final class Bookings {
    public static final List<String> BOOKING_STATUSES =
        List.of("pending", "confirmed", "cancelled", "completed", "no-show");
    public static final Map<String, List<String>> STATUS_TRANSITIONS =
        Map.of(
            "pending", List.of("confirmed", "cancelled"),
            "confirmed", List.of("cancelled", "completed", "no-show"),
            "cancelled", List.of(),
            "completed", List.of(),
            "no-show", List.of());

    public static String computeEndTime(String startIso, int durationMinutes) {
      return java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSSX")
          .withZone(java.time.ZoneOffset.UTC)
          .format(Instant.parse(startIso).plus(durationMinutes, ChronoUnit.MINUTES));
    }

    public static boolean overlaps(String s1, String e1, String s2, String e2) {
      Instant a1 = Instant.parse(s1);
      Instant b1 = Instant.parse(e1);
      Instant a2 = Instant.parse(s2);
      Instant b2 = Instant.parse(e2);
      return a1.isBefore(b2) && a2.isBefore(b1);
    }

    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS bookings (id TEXT PRIMARY KEY, \"resourceId\" TEXT NOT NULL, \"userId\" TEXT NOT NULL, \"startTime\" TEXT NOT NULL, \"endTime\" TEXT NOT NULL, status TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> book(
        Database.Store store, String resourceId, String userId, String startIso, int durationMin)
        throws SQLException {
      String endIso = computeEndTime(startIso, durationMin);
      var existing =
          store.findMany(
              "bookings",
              new Database.Options(
                  List.of(new Database.Where("resourceId", "=", resourceId)),
                  null,
                  null,
                  null,
                  null));
      for (var b : existing) {
        if (!"cancelled".equals(b.get("status"))
            && overlaps(
                startIso,
                endIso,
                String.valueOf(b.get("startTime")),
                String.valueOf(b.get("endTime")))) {
          throw new IllegalStateException("Time slot unavailable");
        }
      }
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("resourceId", resourceId);
      row.put("userId", userId);
      row.put("startTime", startIso);
      row.put("endTime", endIso);
      row.put("status", "pending");
      row.put("createdAt", Instant.now().toString());
      store.create("bookings", row);
      return row;
    }
  }

  // ---- @molecule/api-resource-property & @molecule/api-resource-room-type ----
  public static final class Hospitality {
    public static void ensureSchema(Database.Pool pool) throws SQLException {
      pool.query(
          "CREATE TABLE IF NOT EXISTS properties (id TEXT PRIMARY KEY, name TEXT NOT NULL, address TEXT, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS property_units (id TEXT PRIMARY KEY, \"propertyId\" TEXT NOT NULL, label TEXT NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
      pool.query(
          "CREATE TABLE IF NOT EXISTS room_types (id TEXT PRIMARY KEY, \"propertyId\" TEXT NOT NULL, name TEXT NOT NULL, capacity INTEGER NOT NULL, \"basePrice\" REAL NOT NULL, \"createdAt\" TEXT NOT NULL)",
          List.of());
    }

    public static Map<String, Object> createProperty(
        Database.Store store, String name, String address) throws SQLException {
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("name", name);
      row.put("address", address);
      row.put("createdAt", Instant.now().toString());
      store.create("properties", row);
      return row;
    }

    public static Map<String, Object> createRoomType(
        Database.Store store, String propertyId, String name, int capacity, double basePrice)
        throws SQLException {
      var row = new LinkedHashMap<String, Object>();
      row.put("id", UUID.randomUUID().toString());
      row.put("propertyId", propertyId);
      row.put("name", name);
      row.put("capacity", capacity);
      row.put("basePrice", basePrice);
      row.put("createdAt", Instant.now().toString());
      store.create("room_types", row);
      return row;
    }
  }
}
