package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.security.*;
import java.time.*;
import java.util.*;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * HS256 sessions with explicit algorithm and token-type checks. Decode alone never authenticates.
 */
public final class WebCryptoJwt implements SessionTokens {
  private static final ObjectMapper JSON =
      new ObjectMapper()
          .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
          .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
  private static final Base64.Encoder ENCODER = Base64.getUrlEncoder().withoutPadding();
  private static final Base64.Decoder DECODER = Base64.getUrlDecoder();
  private static final String HEADER =
      ENCODER.encodeToString("{\"alg\":\"HS256\",\"typ\":\"JWT\"}".getBytes(UTF_8));
  private final SecretKeySpec key;
  private final long lifetime;
  private final Clock clock;

  public WebCryptoJwt(String secret) {
    this(secret, 604800, Clock.systemUTC());
  }

  public WebCryptoJwt(String secret, long lifetime, Clock clock) {
    var bytes = secret.getBytes(UTF_8);
    if (bytes.length < 32)
      throw new IllegalArgumentException("JWT signing requires a secret of at least 32 bytes.");
    if (lifetime <= 0 || lifetime > 9007199254740991L)
      throw new IllegalArgumentException("JWT lifetime must be a positive integer in seconds.");
    this.key = new SecretKeySpec(bytes, "HmacSHA256");
    this.lifetime = lifetime;
    this.clock = clock;
  }

  private byte[] signature(String data) {
    try {
      var mac = Mac.getInstance("HmacSHA256");
      mac.init(key);
      return mac.doFinal(data.getBytes(UTF_8));
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException(e);
    }
  }

  private String signPayload(Object payload) {
    try {
      var data = HEADER + "." + ENCODER.encodeToString(JSON.writeValueAsBytes(payload));
      return data + "." + ENCODER.encodeToString(signature(data));
    } catch (IOException e) {
      throw new IllegalArgumentException(e);
    }
  }

  public String sign(Map<String, ?> payload) {
    long now = clock.instant().getEpochSecond();
    var claims = new LinkedHashMap<String, Object>(payload);
    claims.put("iat", now);
    claims.put("exp", now + lifetime);
    return signPayload(claims);
  }

  public String sign(Claims session) {
    if (!valid(session)) throw new IllegalArgumentException("Invalid session claims");
    return signPayload(session);
  }

  private static boolean valid(Claims c) {
    return c.id() != null
        && !c.id().isEmpty()
        && c.userId() != null
        && !c.userId().isEmpty()
        && c.deviceId() != null
        && !c.deviceId().isEmpty()
        && c.exp() > c.iat();
  }

  public Optional<JsonNode> decode(String token) {
    if (token == null) return Optional.empty();
    var parts = token.split("\\.", -1);
    if (parts.length != 3) return Optional.empty();
    try {
      var body = JSON.readTree(DECODER.decode(parts[1]));
      return body != null && body.isObject() ? Optional.of(body) : Optional.empty();
    } catch (IOException | IllegalArgumentException e) {
      return Optional.empty();
    }
  }

  public Optional<JsonNode> verify(String token) {
    return authenticated(token, clock.instant().getEpochSecond());
  }

  private Optional<JsonNode> authenticated(String token, long now) {
    if (token == null) return Optional.empty();
    String[] parts = token.split("\\.", -1);
    if (parts.length != 3) return Optional.empty();
    try {
      byte[] expected = signature(parts[0] + "." + parts[1]);
      if (!MessageDigest.isEqual(expected, DECODER.decode(parts[2]))) return Optional.empty();
      var header = JSON.readTree(DECODER.decode(parts[0]));
      if (header == null
          || !"HS256".equals(header.path("alg").textValue())
          || header.has("crit")
          || !header.path("typ").asText().matches("(?i)(application/)?jwt"))
        return Optional.empty();
      return decode(token)
          .filter(
              p ->
                  p.path("iat").isNumber()
                      && p.path("exp").isNumber()
                      && p.path("exp").asDouble() > now
                      && (!p.has("nbf")
                          || p.path("nbf").isNumber() && p.path("nbf").asDouble() <= now));
    } catch (IOException | IllegalArgumentException e) {
      return Optional.empty();
    }
  }

  public Optional<Claims> verify(String token, long now) {
    if (token == null || token.length() > 8192) return Optional.empty();
    return authenticated(token, now)
        .map(
            p ->
                new Claims(
                    p.path("id").textValue(),
                    p.path("userId").textValue(),
                    p.path("deviceId").textValue(),
                    p.path("iat").longValue(),
                    p.path("exp").longValue()))
        .filter(WebCryptoJwt::valid);
  }
}
