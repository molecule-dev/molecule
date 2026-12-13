package dev.molecule;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.security.interfaces.ECPrivateKey;
import java.security.interfaces.ECPublicKey;
import java.security.interfaces.RSAPrivateKey;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.*;
import java.time.Clock;
import java.util.*;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** Multi-algorithm JWT provider matching @molecule/api-jwt-jsonwebtoken. */
public final class JsonWebToken implements Jwt.Provider {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final Base64.Encoder B64_ENC = Base64.getUrlEncoder().withoutPadding();
  private static final Base64.Decoder B64_DEC = Base64.getUrlDecoder();
  private static final Pattern ALG_RE = Pattern.compile("^(?:HS|RS|PS|ES)(?:256|384|512)$");
  private static final Pattern DURATION_RE =
      Pattern.compile(
          "^\\s*(-?\\d+(?:\\.\\d+)?)\\s*(ms|msecs?|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?|y|yrs?|years?)?\\s*$",
          Pattern.CASE_INSENSITIVE);
  private static final TypeReference<Map<String, Object>> MAP_TYPE = new TypeReference<>() {};

  private final Clock clock;

  public JsonWebToken() {
    this(Clock.systemUTC());
  }

  public JsonWebToken(Clock clock) {
    this.clock = Objects.requireNonNull(clock);
  }

  public static boolean isSigningAlgorithm(String value) {
    return value != null && ALG_RE.matcher(value).matches();
  }

  private static boolean isNonemptyString(Object value) {
    return value instanceof String s && !s.trim().isEmpty();
  }

  static long parseDurationSeconds(Object value) {
    if (value instanceof Number n) {
      double d = n.doubleValue();
      if (!Double.isFinite(d)) throw new IllegalArgumentException("Invalid duration");
      return (long) Math.floor(d);
    }
    if (value instanceof String s) {
      var m = DURATION_RE.matcher(s);
      if (!m.matches()) throw new IllegalArgumentException("Invalid duration: " + s);
      double n = Double.parseDouble(m.group(1));
      String unit = m.group(2);
      if (unit == null) return (long) Math.floor(n / 1000.0);
      double ms =
          switch (unit.toLowerCase(Locale.ROOT)) {
            case "ms", "msec", "msecs", "millisecond", "milliseconds" -> n;
            case "s", "sec", "secs", "second", "seconds" -> n * 1000.0;
            case "m", "min", "mins", "minute", "minutes" -> n * 60_000.0;
            case "h", "hr", "hrs", "hour", "hours" -> n * 3_600_000.0;
            case "d", "day", "days" -> n * 86_400_000.0;
            case "w", "week", "weeks" -> n * 604_800_000.0;
            case "y", "yr", "yrs", "year", "years" -> n * 31_557_600_000.0;
            default -> throw new IllegalArgumentException("Invalid duration unit: " + unit);
          };
      return (long) Math.floor(ms / 1000.0);
    }
    throw new IllegalArgumentException("Invalid duration value");
  }

  @Override
  public String sign(Map<String, Object> payload, Jwt.SignOptions options, String privateKey) {
    if (privateKey == null || privateKey.isEmpty()) {
      throw new IllegalArgumentException(
          "JWT private key is required for signing: call sign() from @molecule/api-jwt, which passes JWT_PRIVATE_KEY, or pass the key as the third argument of getProvider().sign().");
    }
    var opts = options == null ? Jwt.SignOptions.defaults() : options;
    Map<String, Object> customHeader = opts.header();
    if (customHeader != null && customHeader.containsKey("__proto__")) {
      throw new IllegalArgumentException("Invalid JWT signing header.");
    }
    String headerAlg =
        customHeader != null && customHeader.get("alg") instanceof String s ? s : null;
    String algorithm =
        opts.algorithm() != null ? opts.algorithm() : (headerAlg != null ? headerAlg : "HS256");
    if (!isSigningAlgorithm(algorithm)) {
      throw new IllegalArgumentException("JWT signing requires a supported signature algorithm.");
    }
    if (customHeader != null
        && customHeader.containsKey("alg")
        && !algorithm.equals(customHeader.get("alg"))) {
      throw new IllegalArgumentException("JWT header algorithm must match the signing algorithm.");
    }

    var header = new LinkedHashMap<String, Object>();
    header.put("alg", algorithm);
    header.put("typ", "JWT");
    if (customHeader != null) header.putAll(customHeader);

    var claims = new LinkedHashMap<String, Object>(payload == null ? Map.of() : payload);
    long nowSec = clock.instant().getEpochSecond();
    boolean noTimestamp = Boolean.TRUE.equals(opts.noTimestamp());
    long iat =
        claims.get("iat") instanceof Number n ? n.longValue() : (!noTimestamp ? nowSec : nowSec);
    if (!noTimestamp && !claims.containsKey("iat")) claims.put("iat", iat);
    if (opts.expiresIn() != null) {
      if (claims.containsKey("exp")) {
        throw new IllegalArgumentException(
            "Bad \"options.expiresIn\" option the payload already has an \"exp\" property.");
      }
      claims.put("exp", iat + parseDurationSeconds(opts.expiresIn()));
    }
    if (opts.notBefore() != null) {
      if (claims.containsKey("nbf")) {
        throw new IllegalArgumentException(
            "Bad \"options.notBefore\" option the payload already has an \"nbf\" property.");
      }
      claims.put("nbf", iat + parseDurationSeconds(opts.notBefore()));
    }
    if (opts.audience() != null) {
      if (claims.containsKey("aud")) throw new IllegalArgumentException("Payload already has aud");
      claims.put("aud", opts.audience());
    }
    if (opts.issuer() != null) {
      if (claims.containsKey("iss")) throw new IllegalArgumentException("Payload already has iss");
      claims.put("iss", opts.issuer());
    }
    if (opts.subject() != null) {
      if (claims.containsKey("sub")) throw new IllegalArgumentException("Payload already has sub");
      claims.put("sub", opts.subject());
    }
    if (opts.jwtid() != null) {
      if (claims.containsKey("jti")) throw new IllegalArgumentException("Payload already has jti");
      claims.put("jti", opts.jwtid());
    }

    try {
      String signingInput =
          B64_ENC.encodeToString(JSON.writeValueAsBytes(header))
              + "."
              + B64_ENC.encodeToString(JSON.writeValueAsBytes(claims));
      byte[] sig =
          computeSignature(algorithm, signingInput.getBytes(StandardCharsets.US_ASCII), privateKey);
      return signingInput + "." + B64_ENC.encodeToString(sig);
    } catch (RuntimeException e) {
      throw e;
    } catch (Exception e) {
      throw new IllegalArgumentException("JWT signing failed: " + e.getMessage(), e);
    }
  }

  @Override
  public Object verify(String token, Jwt.VerifyOptions options, String publicKey) {
    if (publicKey == null || publicKey.isEmpty()) {
      throw new IllegalArgumentException(
          "JWT public key is required for verification: call verify() from @molecule/api-jwt, which passes JWT_PUBLIC_KEY, or pass the key as the third argument of getProvider().verify().");
    }
    var opts = options == null ? Jwt.VerifyOptions.defaults() : options;
    if (opts.algorithms() != null) {
      if (opts.algorithms().isEmpty()
          || !opts.algorithms().stream().allMatch(JsonWebToken::isSigningAlgorithm)) {
        throw new IllegalArgumentException(
            "JWT algorithms must be a non-empty array of supported signature algorithms.");
      }
    }
    validateClaimRestriction("issuer", opts.issuer());
    validateClaimRestriction("audience", opts.audience());
    if (opts.subject() != null && !isNonemptyString(opts.subject())) {
      throw new IllegalArgumentException("JWT subject must be a non-empty string.");
    }
    if (opts.maxAge() != null) {
      boolean okNum = opts.maxAge() instanceof Number n && Double.isFinite(n.doubleValue());
      if (!okNum && !isNonemptyString(opts.maxAge())) {
        throw new IllegalArgumentException(
            "JWT maxAge must be a finite number or a non-empty duration.");
      }
    }
    double tolerance = 0.0;
    if (opts.clockTolerance() != null) {
      if (!Double.isFinite(opts.clockTolerance()) || opts.clockTolerance() < 0) {
        throw new IllegalArgumentException(
            "JWT clock tolerance must be a finite, non-negative number of seconds.");
      }
      tolerance = opts.clockTolerance();
    }

    if (token == null || token.isBlank()) {
      throw new IllegalArgumentException("jwt must be provided");
    }
    String[] parts = token.split("\\.", -1);
    if (parts.length != 3) throw new IllegalArgumentException("jwt malformed");

    Map<String, Object> header;
    Map<String, Object> payload;
    try {
      header = JSON.readValue(B64_DEC.decode(parts[0]), MAP_TYPE);
      payload = JSON.readValue(B64_DEC.decode(parts[1]), MAP_TYPE);
    } catch (Exception e) {
      throw new IllegalArgumentException("invalid token", e);
    }

    String alg = header.get("alg") instanceof String s ? s : null;
    if (!isSigningAlgorithm(alg)) throw new IllegalArgumentException("invalid algorithm");
    List<String> allowed = opts.algorithms();
    if (allowed != null && !allowed.contains(alg)) {
      throw new IllegalArgumentException("invalid algorithm");
    }
    if (allowed == null) {
      boolean isPem = publicKey.contains("BEGIN ");
      if (isPem && alg.startsWith("HS")) throw new IllegalArgumentException("invalid algorithm");
      if (!isPem && !alg.startsWith("HS")) throw new IllegalArgumentException("invalid algorithm");
    }

    try {
      byte[] sig = B64_DEC.decode(parts[2]);
      boolean valid =
          verifySignature(
              alg, (parts[0] + "." + parts[1]).getBytes(StandardCharsets.US_ASCII), sig, publicKey);
      if (!valid) throw new IllegalArgumentException("invalid signature");
    } catch (IllegalArgumentException e) {
      throw e;
    } catch (Exception e) {
      throw new IllegalArgumentException("invalid signature", e);
    }

    double nowSec = clock.instant().toEpochMilli() / 1000.0;
    if (payload.containsKey("nbf")) {
      if (!(payload.get("nbf") instanceof Number nbf))
        throw new IllegalArgumentException("invalid nbf value");
      if (nbf.doubleValue() > nowSec + tolerance) {
        throw new IllegalArgumentException("jwt not active");
      }
    }
    if (payload.containsKey("exp")) {
      if (!(payload.get("exp") instanceof Number exp))
        throw new IllegalArgumentException("invalid exp value");
      if (nowSec - tolerance >= exp.doubleValue()) {
        throw new IllegalArgumentException("jwt expired");
      }
    }
    if (opts.maxAge() != null) {
      if (!(payload.get("iat") instanceof Number iat)) {
        throw new IllegalArgumentException("iat required when maxAge is specified");
      }
      long maxAgeSec =
          opts.maxAge() instanceof Number n && n.doubleValue() == 0.0
              ? 0L
              : parseDurationSeconds(opts.maxAge());
      if (nowSec - tolerance >= iat.doubleValue() + maxAgeSec) {
        throw new IllegalArgumentException("maxAge exceeded");
      }
    }
    if (opts.issuer() != null) {
      String actualIss = payload.get("iss") instanceof String s ? s : null;
      if (!matchesStringOrList(actualIss, opts.issuer())) {
        throw new IllegalArgumentException("jwt issuer invalid");
      }
    }
    if (opts.subject() != null) {
      if (!opts.subject().equals(payload.get("sub"))) {
        throw new IllegalArgumentException("jwt subject invalid");
      }
    }
    if (opts.jwtid() != null) {
      if (!opts.jwtid().equals(payload.get("jti"))) {
        throw new IllegalArgumentException("jwt jwtid invalid");
      }
    }
    if (opts.audience() != null) {
      Object audObj = payload.get("aud");
      List<String> tokenAuds = new ArrayList<>();
      if (audObj instanceof String s) tokenAuds.add(s);
      else if (audObj instanceof List<?> list) {
        for (Object o : list) if (o instanceof String s) tokenAuds.add(s);
      }
      boolean matched = tokenAuds.stream().anyMatch(a -> matchesStringOrList(a, opts.audience()));
      if (!matched) throw new IllegalArgumentException("jwt audience invalid");
    }

    if (Boolean.TRUE.equals(opts.complete())) {
      return new Jwt.Decoded(header, payload, parts[2]);
    }
    return payload;
  }

  @Override
  public Object decode(String token, Jwt.DecodeOptions options) {
    if (token == null || token.isBlank()) return null;
    String[] parts = token.split("\\.", -1);
    if (parts.length != 3) return null;
    try {
      Map<String, Object> header = JSON.readValue(B64_DEC.decode(parts[0]), MAP_TYPE);
      byte[] bodyBytes = B64_DEC.decode(parts[1]);
      Object payload;
      try {
        payload = JSON.readValue(bodyBytes, MAP_TYPE);
      } catch (Exception e) {
        if (options != null && options.json()) return null;
        payload = new String(bodyBytes, StandardCharsets.UTF_8);
      }
      if (options != null && options.complete()) {
        return new Jwt.Decoded(header, payload, parts[2]);
      }
      return payload;
    } catch (Exception ignored) {
      return null;
    }
  }

  private static void validateClaimRestriction(String claim, Object expected) {
    if (expected == null) return;
    if (isNonemptyString(expected)) return;
    if (expected instanceof List<?> list
        && !list.isEmpty()
        && list.stream().allMatch(JsonWebToken::isNonemptyString)) return;
    throw new IllegalArgumentException(
        "JWT " + claim + " must be a non-empty string or array of non-empty strings.");
  }

  private static boolean matchesStringOrList(String actual, Object expected) {
    if (actual == null) return false;
    if (expected instanceof String s) return s.equals(actual);
    if (expected instanceof List<?> list) return list.contains(actual);
    return false;
  }

  private static byte[] computeSignature(String alg, byte[] input, String key) throws Exception {
    if (alg.startsWith("HS")) {
      String jca = "HmacSHA" + alg.substring(2);
      var mac = Mac.getInstance(jca);
      mac.init(new SecretKeySpec(key.getBytes(StandardCharsets.UTF_8), jca));
      return mac.doFinal(input);
    }
    PrivateKey priv = parsePrivateKey(alg, key);
    if (priv instanceof RSAPrivateKey rsa && rsa.getModulus().bitLength() < 2048) {
      throw new IllegalArgumentException("RSA key size must be at least 2048 bits");
    }
    Signature sig = newSignature(alg);
    sig.initSign(priv);
    sig.update(input);
    return sig.sign();
  }

  private static boolean verifySignature(String alg, byte[] input, byte[] sigBytes, String key)
      throws Exception {
    if (alg.startsWith("HS")) {
      byte[] expected = computeSignature(alg, input, key);
      return MessageDigest.isEqual(expected, sigBytes);
    }
    PublicKey pub = parsePublicKey(alg, key);
    if (pub instanceof RSAPublicKey rsa && rsa.getModulus().bitLength() < 2048) {
      throw new IllegalArgumentException("RSA key size must be at least 2048 bits");
    }
    Signature sig = newSignature(alg);
    sig.initVerify(pub);
    sig.update(input);
    return sig.verify(sigBytes);
  }

  private static Signature newSignature(String alg) throws Exception {
    return switch (alg) {
      case "RS256" -> Signature.getInstance("SHA256withRSA");
      case "RS384" -> Signature.getInstance("SHA384withRSA");
      case "RS512" -> Signature.getInstance("SHA512withRSA");
      case "PS256" -> {
        var s = Signature.getInstance("RSASSA-PSS");
        s.setParameter(new PSSParameterSpec("SHA-256", "MGF1", MGF1ParameterSpec.SHA256, 32, 1));
        yield s;
      }
      case "PS384" -> {
        var s = Signature.getInstance("RSASSA-PSS");
        s.setParameter(new PSSParameterSpec("SHA-384", "MGF1", MGF1ParameterSpec.SHA384, 48, 1));
        yield s;
      }
      case "PS512" -> {
        var s = Signature.getInstance("RSASSA-PSS");
        s.setParameter(new PSSParameterSpec("SHA-512", "MGF1", MGF1ParameterSpec.SHA512, 64, 1));
        yield s;
      }
      case "ES256" -> Signature.getInstance("SHA256withECDSAinP1363Format");
      case "ES384" -> Signature.getInstance("SHA384withECDSAinP1363Format");
      case "ES512" -> Signature.getInstance("SHA512withECDSAinP1363Format");
      default -> throw new IllegalArgumentException("Unsupported algorithm: " + alg);
    };
  }

  private static PrivateKey parsePrivateKey(String alg, String pem) throws Exception {
    byte[] der = Jwt.decodePem(pem);
    String family = alg.startsWith("ES") ? "EC" : "RSA";
    PrivateKey priv = KeyFactory.getInstance(family).generatePrivate(new PKCS8EncodedKeySpec(der));
    if (family.equals("EC") && !(priv instanceof ECPrivateKey))
      throw new IllegalArgumentException("Expected EC private key");
    return priv;
  }

  private static PublicKey parsePublicKey(String alg, String pem) throws Exception {
    if (pem.contains("PRIVATE KEY")) {
      pem =
          Jwt.derivePublicKey(pem)
              .orElseThrow(() -> new IllegalArgumentException("Cannot derive public key"));
    }
    byte[] der = Jwt.decodePem(pem);
    String family = alg.startsWith("ES") ? "EC" : "RSA";
    PublicKey pub = KeyFactory.getInstance(family).generatePublic(new X509EncodedKeySpec(der));
    if (family.equals("EC") && !(pub instanceof ECPublicKey))
      throw new IllegalArgumentException("Expected EC public key");
    return pub;
  }
}
