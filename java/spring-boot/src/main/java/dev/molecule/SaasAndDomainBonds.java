package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.*;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * SaaS and domain bonds: calendar (google, microsoft), shipping (easypost, shippo), video
 * meetings/rooms (zoom, daily-co, livekit), wearables (fitbit, oura), drug-database-rxnorm,
 * nutrition-database-open-food-facts, esign-hellosign, kyc-stripe-identity, external-auth-supabase,
 * error-tracking-sentry, oauth-client-generic, import-export-csv, secrets-molecule.
 */
public final class SaasAndDomainBonds {
  private SaasAndDomainBonds() {}

  // ---- Calendar (google, microsoft) ----
  public record TimeWindow(Instant start, Instant end) {}

  public static List<TimeWindow> computeFreeSlots(
      Instant rangeStart, Instant rangeEnd, List<TimeWindow> busy) {
    var sorted = new ArrayList<>(busy == null ? List.<TimeWindow>of() : busy);
    sorted.sort(Comparator.comparing(TimeWindow::start));
    var free = new ArrayList<TimeWindow>();
    Instant cursor = rangeStart;
    for (var b : sorted) {
      if (b.end().isBefore(cursor) || b.start().isAfter(rangeEnd)) continue;
      if (b.start().isAfter(cursor)) free.add(new TimeWindow(cursor, b.start()));
      if (b.end().isAfter(cursor)) cursor = b.end();
    }
    if (cursor.isBefore(rangeEnd)) free.add(new TimeWindow(cursor, rangeEnd));
    return free;
  }

  // ---- Shipping (easypost, shippo) ----
  public static JsonNode createShipment(
      String provider, String baseUrl, String apiKey, Map<String, Object> shipment)
      throws IOException {
    String base =
        baseUrl != null && !baseUrl.isBlank()
            ? baseUrl
            : ("shippo".equals(provider)
                ? "https://api.goshippo.com"
                : "https://api.easypost.com/v2");
    String auth = "shippo".equals(provider) ? "ShippoToken " + apiKey : "Bearer " + apiKey;
    return AiAgentsAndEmbeddingBonds.postJson(
        URI.create(base + "/shipments"), Map.of("Authorization", auth), shipment);
  }

  // ---- Video Meetings & Rooms (zoom, daily-co, livekit) ----
  public static String createLiveKitToken(
      String apiKey, String apiSecret, String room, String identity) {
    var claims = new LinkedHashMap<String, Object>();
    claims.put("iss", apiKey);
    claims.put("sub", identity);
    claims.put("video", Map.of("roomJoin", true, "room", room));
    return new JsonWebToken().sign(claims, new Jwt.SignOptions("HS256", "1h"), apiSecret);
  }

  public static JsonNode createVideoMeetingOrRoom(
      String provider, String baseUrl, String token, String topicOrRoom) throws IOException {
    String path = "zoom".equals(provider) ? "/v2/users/me/meetings" : "/v1/rooms";
    var body =
        "zoom".equals(provider)
            ? Map.<String, Object>of("topic", topicOrRoom, "type", 2)
            : Map.<String, Object>of("name", topicOrRoom);
    return AiAgentsAndEmbeddingBonds.postJson(
        URI.create(baseUrl + path), Map.of("Authorization", "Bearer " + token), body);
  }

  // ---- Wearables (fitbit, oura) ----
  public static final String FITBIT_PROVIDER_NAME = "fitbit";
  public static final String OURA_PROVIDER_NAME = "oura";

  public static String mapFitbitSleepStage(String stage) {
    return switch (Objects.requireNonNullElse(stage, "").toLowerCase(Locale.ROOT)) {
      case "deep" -> "deep";
      case "light" -> "light";
      case "rem" -> "rem";
      case "wake", "awake" -> "awake";
      default -> "unknown";
    };
  }

  public static String mapOuraSleepPhaseDigit(String digit) {
    return switch (Objects.requireNonNullElse(digit, "")) {
      case "1" -> "deep";
      case "2" -> "light";
      case "3" -> "rem";
      case "4" -> "awake";
      default -> "unknown";
    };
  }

  // ---- CSV Import/Export (@molecule/api-import-export-csv) ----
  public static List<Map<String, String>> parseCsv(String csv) {
    var rows = new ArrayList<Map<String, String>>();
    if (csv == null || csv.isBlank()) return rows;
    String[] lines = csv.trim().split("\\r?\\n");
    if (lines.length < 2) return rows;
    List<String> headers = splitCsvLine(lines[0]);
    for (int i = 1; i < lines.length; i++) {
      if (lines[i].isBlank()) continue;
      List<String> vals = splitCsvLine(lines[i]);
      var row = new LinkedHashMap<String, String>();
      for (int c = 0; c < headers.size(); c++) {
        row.put(headers.get(c), c < vals.size() ? vals.get(c) : "");
      }
      rows.add(row);
    }
    return rows;
  }

  private static List<String> splitCsvLine(String line) {
    var out = new ArrayList<String>();
    var cur = new StringBuilder();
    boolean inQuotes = false;
    for (int i = 0; i < line.length(); i++) {
      char c = line.charAt(i);
      if (inQuotes) {
        if (c == '"' && i + 1 < line.length() && line.charAt(i + 1) == '"') {
          cur.append('"');
          i++;
        } else if (c == '"') inQuotes = false;
        else cur.append(c);
      } else {
        if (c == '"') inQuotes = true;
        else if (c == ',') {
          out.add(cur.toString());
          cur.setLength(0);
        } else cur.append(c);
      }
    }
    out.add(cur.toString());
    return out;
  }

  public static String formatCsv(List<Map<String, Object>> rows) {
    if (rows == null || rows.isEmpty()) return "";
    var headers = new ArrayList<>(rows.getFirst().keySet());
    var lines = new ArrayList<String>();
    lines.add(String.join(",", headers.stream().map(SaasAndDomainBonds::escapeCsv).toList()));
    for (var r : rows) {
      var cols = new ArrayList<String>();
      for (String h : headers) {
        Object v = r.get(h);
        cols.add(escapeCsv(v == null ? "" : String.valueOf(v)));
      }
      lines.add(String.join(",", cols));
    }
    return String.join("\n", lines);
  }

  private static String escapeCsv(String val) {
    if (val.contains(",") || val.contains("\"") || val.contains("\n") || val.contains("\r")) {
      return "\"" + val.replace("\"", "\"\"") + "\"";
    }
    return val;
  }

  // ---- KYC Stripe Identity, HelloSign, RxNorm, OpenFoodFacts, Supabase, Sentry, Generic OAuth,
  // Molecule Secrets ----
  public static boolean verifyStripeSignature(String payload, String sigHeader, String secret) {
    if (payload == null || sigHeader == null || secret == null) return false;
    String timestamp = null;
    String v1 = null;
    for (String part : sigHeader.split(",")) {
      String[] kv = part.trim().split("=", 2);
      if (kv.length == 2) {
        if ("t".equals(kv[0])) timestamp = kv[1];
        else if ("v1".equals(kv[0])) v1 = kv[1];
      }
    }
    if (timestamp == null || v1 == null) return false;
    try {
      var mac = Mac.getInstance("HmacSHA256");
      mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
      String expected =
          HexFormat.of()
              .formatHex(mac.doFinal((timestamp + "." + payload).getBytes(StandardCharsets.UTF_8)));
      return MessageDigest.isEqual(
          expected.getBytes(StandardCharsets.UTF_8), v1.getBytes(StandardCharsets.UTF_8));
    } catch (Exception e) {
      return false;
    }
  }

  public static JsonNode callDomainApi(
      String baseUrl, String path, Map<String, String> headers, Object body) throws IOException {
    return AiAgentsAndEmbeddingBonds.postJson(
        URI.create(baseUrl + path),
        headers == null ? Map.of() : headers,
        body == null ? Map.of() : body);
  }

  public static String buildGenericOAuthUrl(
      String authEndpoint, String clientId, String redirectUri, String scope, String state) {
    return authEndpoint
        + "?response_type=code&client_id="
        + java.net.URLEncoder.encode(clientId, StandardCharsets.UTF_8)
        + "&redirect_uri="
        + java.net.URLEncoder.encode(redirectUri, StandardCharsets.UTF_8)
        + "&scope="
        + java.net.URLEncoder.encode(scope, StandardCharsets.UTF_8)
        + "&state="
        + java.net.URLEncoder.encode(state, StandardCharsets.UTF_8);
  }
}
