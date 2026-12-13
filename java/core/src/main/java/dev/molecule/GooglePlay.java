package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.security.*;
import java.security.spec.PKCS8EncodedKeySpec;
import java.time.*;
import java.time.format.*;
import java.util.*;

public final class GooglePlay implements Payments.Receipts, Payments.Notifications {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final DateTimeFormatter ISO =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private static final String TOKEN_URL = "https://oauth2.googleapis.com/token";
  private static final String SCOPE = "https://www.googleapis.com/auth/androidpublisher";
  private static final List<String> TYPES =
      List.of(
          "",
          "renewed",
          "renewed",
          "unsubscribed",
          "renewed",
          "on_hold",
          "grace_period",
          "renewed",
          "price_change",
          "deferred",
          "paused",
          "paused",
          "revoked",
          "expired");
  private final Clock clock;
  private final Http http;
  private final Secrets secrets;
  private final String key, app;
  private String token;
  private long expiresAt;

  public GooglePlay(BondRegistry registry, Map<String, String> env, Clock clock) {
    this.clock = clock;
    http = new Http(registry);
    secrets = new Secrets(registry, env);
    key = env.get("GOOGLE_API_SERVICE_KEY_OBJECT");
    app = env.get("GOOGLE_PLAY_PACKAGE_NAME");
  }

  private static String encode(byte[] bytes) {
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
  }

  private static boolean present(String value) {
    return value != null && !value.isEmpty();
  }

  private static String text(JsonNode n, String key) {
    return n.path(key).textValue();
  }

  private synchronized String accessToken() throws IOException, InterruptedException {
    if (!present(key))
      throw secrets.configNotConfiguredError("GOOGLE_API_SERVICE_KEY_OBJECT", "payments");
    if (!present(app))
      throw secrets.configNotConfiguredError("GOOGLE_PLAY_PACKAGE_NAME", "payments");
    long now = clock.instant().getEpochSecond();
    if (token != null && now < expiresAt - 60) return token;
    JsonNode account;
    try {
      account = JSON.readTree(key);
    } catch (IOException invalid) {
      throw new IOException(
          "Error parsing Google API service key object: GOOGLE_API_SERVICE_KEY_OBJECT is set but is not valid JSON.");
    }
    var email = text(account, "client_email");
    var pem = text(account, "private_key");
    if (!present(email) || !present(pem)) throw new IOException("Invalid Google service account");
    String input =
        encode(JSON.writeValueAsBytes(Map.of("alg", "RS256", "typ", "JWT")))
            + "."
            + encode(
                JSON.writeValueAsBytes(
                    Map.of(
                        "iss",
                        email,
                        "aud",
                        TOKEN_URL,
                        "scope",
                        SCOPE,
                        "iat",
                        now,
                        "exp",
                        now + 3600)));
    String assertion;
    try {
      var bytes =
          Base64.getDecoder()
              .decode(
                  pem.replace("-----BEGIN PRIVATE KEY-----", "")
                      .replace("-----END PRIVATE KEY-----", "")
                      .replaceAll("\\s", ""));
      var sig = Signature.getInstance("SHA256withRSA");
      sig.initSign(KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(bytes)));
      sig.update(input.getBytes(UTF_8));
      assertion = input + "." + encode(sig.sign());
    } catch (IllegalArgumentException | GeneralSecurityException invalid) {
      throw new IOException("Invalid Google service account key");
    }
    var response =
        http.post(
            TOKEN_URL,
            MarketHttp.params(
                "grant_type",
                "urn:ietf:params:oauth:grant-type:jwt-bearer",
                "assertion",
                assertion),
            Map.of(
                "headers",
                Map.of("Content-Type", "application/x-www-form-urlencoded"),
                "redirect",
                "manual",
                "timeout",
                15000));
    JsonNode body = JSON.valueToTree(response.data());
    if (response.status() != 200 || !present(text(body, "access_token")))
      throw new IOException("Google service account authorization failed");
    expiresAt = now + Math.min(3600, body.path("expires_in").asLong(0));
    token = text(body, "access_token");
    return token;
  }

  private JsonNode call(String product, String purchase, boolean subscription, boolean acknowledge)
      throws IOException, InterruptedException {
    var auth = accessToken();
    var category =
        subscription && !acknowledge
            ? "subscriptionsv2"
            : (subscription ? "subscriptions/" : "products/") + Payments.component(product);
    String url =
        "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/"
            + Payments.component(app)
            + "/purchases/"
            + category
            + "/tokens/"
            + Payments.component(purchase)
            + (acknowledge ? ":acknowledge" : "");
    var response =
        http.request(
            url,
            Map.of(
                "headers",
                Map.of("Authorization", "Bearer " + auth),
                "method",
                acknowledge ? "POST" : "GET",
                "redirect",
                "manual",
                "timeout",
                15000,
                "maxResponseBytes",
                8388608));
    if (response.status() < 200 || response.status() >= 300)
      throw new IOException("Google Play request failed with status " + response.status());
    return JSON.valueToTree(response.data());
  }

  public JsonNode verifySubscription(String product, String purchase)
      throws IOException, InterruptedException {
    return call(product, purchase, true, false);
  }

  public JsonNode verifyProduct(String product, String purchase)
      throws IOException, InterruptedException {
    return call(product, purchase, false, false);
  }

  public void acknowledgeSubscription(String product, String purchase)
      throws IOException, InterruptedException {
    call(product, purchase, true, true);
  }

  public void acknowledgeProduct(String product, String purchase)
      throws IOException, InterruptedException {
    call(product, purchase, false, true);
  }

  private static JsonNode line(JsonNode s, String product) {
    for (var l : s.path("lineItems")) if (product.equals(text(l, "productId"))) return l;
    return com.fasterxml.jackson.databind.node.MissingNode.getInstance();
  }

  private static String status(JsonNode s) {
    return switch (s.path("subscriptionState").asText()) {
      case "SUBSCRIPTION_STATE_PENDING" -> "pending";
      case "SUBSCRIPTION_STATE_ACTIVE", "SUBSCRIPTION_STATE_IN_GRACE_PERIOD" -> "active";
      case "SUBSCRIPTION_STATE_PAUSED" -> "paused";
      case "SUBSCRIPTION_STATE_ON_HOLD" -> "past_due";
      case "SUBSCRIPTION_STATE_CANCELED" -> "canceled";
      case "SUBSCRIPTION_STATE_EXPIRED" -> "expired";
      default -> "unknown";
    };
  }

  private static Long time(String raw) {
    var value = Syndication.toIso(raw);
    return value == null ? null : Instant.parse(value).toEpochMilli();
  }

  private static boolean renew(JsonNode item) {
    return item.at("/autoRenewingPlan/autoRenewEnabled").isBoolean()
        && item.at("/autoRenewingPlan/autoRenewEnabled").asBoolean();
  }

  public static boolean isSubscriptionActive(JsonNode s) {
    return s != null && "active".equals(status(s));
  }

  public static Payments.Subscription normalizeSubscription(JsonNode s, String product) {
    var item = line(s, product);
    return new Payments.Subscription(
        "google",
        item.path("latestSuccessfulOrderId").asText(""),
        product,
        status(s),
        isSubscriptionActive(s),
        time(text(s, "startTime")),
        time(text(item, "expiryTime")),
        renew(item),
        time(s.at("/canceledStateContext/userInitiatedCancellation/cancelTime").textValue()),
        s);
  }

  private static String customer(String value) {
    try {
      return HexFormat.of()
          .formatHex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(UTF_8)));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  private record Entitlement(String order, String expiry, boolean entitled, boolean auto) {}

  private Entitlement entitlement(JsonNode s, String product) {
    var item = line(s, product);
    if (item.isMissingNode()) return null;
    var order = text(item, "latestSuccessfulOrderId");
    if (!present(order)) order = text(s, "latestOrderId");
    if (!present(order)) return null;
    var raw = text(item, "expiryTime");
    Long ms = raw != null && raw.matches(".*(?:Z|[+-]\\d{2}:\\d{2})$") ? time(raw) : null;
    return new Entitlement(
        order,
        ms == null ? null : ISO.format(Instant.ofEpochMilli(ms)),
        ms != null && ms > clock.millis() && Set.of("active", "canceled").contains(status(s)),
        renew(item));
  }

  private void acknowledge(String product, String purchase, boolean subscription) {
    try {
      call(product, purchase, subscription, true);
    } catch (InterruptedException stopped) {
      Thread.currentThread().interrupt();
    } catch (IOException e) {
      System.getLogger(GooglePlay.class.getName())
          .log(System.Logger.Level.ERROR, "Google Play acknowledgement failed");
    }
  }

  @Override
  public Payments.VerifiedReceipt verifyReceipt(String receipt, String product) {
    return verifyPurchase(receipt, product);
  }

  public Payments.VerifiedReceipt verifyPurchase(String receipt, String product) {
    try {
      var s = verifySubscription(product, receipt);
      var match = entitlement(s, product);
      if (match == null || !match.entitled()) return null;
      if (!"ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED".equals(text(s, "acknowledgementState")))
        acknowledge(product, receipt, true);
      return new Payments.VerifiedReceipt(
          product,
          null,
          match.order(),
          match.expiry(),
          match.auto(),
          Map.of(
              "customerId", customer(receipt), "subscriptionState", text(s, "subscriptionState")));
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return null;
    } catch (IOException e) {
      return null;
    }
  }

  private static boolean fields(
      JsonNode data, String name, Set<String> names, Set<String> numbers) {
    var obj = name == null ? data : data.path(name);
    if (obj.isMissingNode()) return true;
    if (!obj.isObject()) return false;
    for (var k : names) if (obj.has(k) && !obj.get(k).isTextual()) return false;
    for (var k : numbers) if (obj.has(k) && !obj.get(k).isNumber()) return false;
    return true;
  }

  private static boolean valid(JsonNode d) {
    return fields(d, null, Set.of("packageName", "eventTimeMillis"), Set.of())
        && fields(d, "testNotification", Set.of("version"), Set.of())
        && fields(
            d,
            "subscriptionNotification",
            Set.of("purchaseToken", "subscriptionId"),
            Set.of("notificationType"))
        && fields(
            d,
            "oneTimeProductNotification",
            Set.of("version", "purchaseToken", "sku"),
            Set.of("notificationType"))
        && fields(
            d,
            "voidedPurchaseNotification",
            Set.of("purchaseToken", "orderId"),
            Set.of("productType", "refundType"));
  }

  /** Accept only authenticated Pub/Sub deliveries at the HTTP boundary. */
  @Override
  public Payments.ParsedNotification parseNotification(JsonNode body) {
    if (body == null) return null;
    try {
      var d = body.at("/message/data");
      if (d.isTextual()) d = JSON.readTree(Base64.getDecoder().decode(d.textValue()));
      if (!valid(d)
          || d.has("testNotification")
          || d.has("packageName") && !Objects.equals(app, text(d, "packageName"))) return null;
      if (d.has("voidedPurchaseNotification")) {
        var n = d.get("voidedPurchaseNotification");
        String order = text(n, "orderId");
        return present(order) && present(text(n, "purchaseToken"))
            ? new Payments.ParsedNotification(order, null, "refund", null, null)
            : null;
      }
      boolean single = d.has("oneTimeProductNotification");
      var n = d.path(single ? "oneTimeProductNotification" : "subscriptionNotification");
      String token = text(n, "purchaseToken"), product = text(n, single ? "sku" : "subscriptionId");
      int code = n.path("notificationType").asInt();
      if (!present(token)
          || !present(product)
          || code < 1
          || code > (single ? 2 : 13)
          || code != n.path("notificationType").asDouble()) return null;
      if (single) {
        var purchase = verifyProduct(product, token);
        var order = text(purchase, "orderId");
        if (!present(order)
            || !purchase.path("purchaseState").isNumber()
            || purchase.path("purchaseState").asDouble() != code - 1) return null;
        if (code == 1 && purchase.path("acknowledgementState").asInt() != 1)
          acknowledge(product, token, false);
        return new Payments.ParsedNotification(
            order, product, code == 1 ? "purchased" : "canceled", null, null);
      }
      var match = entitlement(verifySubscription(product, token), product);
      if (match == null || (code >= 12) == match.entitled()) return null;
      return new Payments.ParsedNotification(
          match.order(), product, TYPES.get(code), match.expiry(), match.auto(), customer(token));
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return null;
    } catch (IOException | IllegalArgumentException | Secrets.NotConfigured e) {
      return null;
    }
  }
}
