package dev.molecule;

import java.io.IOException;
import java.nio.file.*;
import java.nio.file.attribute.PosixFilePermission;
import java.security.*;
import java.security.interfaces.RSAPrivateCrtKey;
import java.security.spec.*;
import java.util.*;

/** Core JWT provider bond accessor, key management, and signing/verification helpers. */
public final class Jwt extends RequiredBond<Jwt.Provider> {
  public static final List<String> VALID_JWT_ALGORITHMS =
      List.of(
          "RS256", "RS384", "RS512", "HS256", "HS384", "HS512", "ES256", "ES384", "ES512", "PS256",
          "PS384", "PS512");
  public static final long DEFAULT_EXPIRES_TIME = 60L * 60 * 24 * 7;
  public static final long DEFAULT_REFRESH_TIME = 60L * 60;

  public record KeyPairPem(String publicKey, String privateKey) {}

  public record SignOptions(
      String algorithm,
      Object expiresIn,
      Object notBefore,
      Object audience,
      String issuer,
      String jwtid,
      String subject,
      Boolean noTimestamp,
      Map<String, Object> header) {
    public SignOptions(String algorithm, Object expiresIn) {
      this(algorithm, expiresIn, null, null, null, null, null, null, null);
    }

    public static SignOptions defaults() {
      return new SignOptions(null, null, null, null, null, null, null, null, null);
    }
  }

  public record VerifyOptions(
      List<String> algorithms,
      Object audience,
      Object issuer,
      String subject,
      String jwtid,
      Object maxAge,
      Double clockTolerance,
      Boolean complete) {
    public VerifyOptions(List<String> algorithms) {
      this(algorithms, null, null, null, null, null, null, null);
    }

    public static VerifyOptions defaults() {
      return new VerifyOptions(null, null, null, null, null, null, null, null);
    }
  }

  public record DecodeOptions(boolean complete, boolean json) {
    public static DecodeOptions defaults() {
      return new DecodeOptions(false, false);
    }
  }

  public record Decoded(Map<String, Object> header, Object payload, String signature) {}

  public interface Provider {
    String sign(Map<String, Object> payload, SignOptions options, String privateKey);

    Object verify(String token, VerifyOptions options, String publicKey);

    Object decode(String token, DecodeOptions options);
  }

  private final String algorithm;
  private final long expiresTime;
  private final long refreshTime;
  private volatile String defaultPrivateKey;
  private volatile String defaultPublicKey;

  public Jwt(BondRegistry registry) {
    this(registry, Map.of());
  }

  public Jwt(BondRegistry registry, Map<String, String> env) {
    super(
        registry,
        "jwt",
        Provider.class,
        "No JWT provider has been bonded. Call setProvider() first.",
        true);
    this.algorithm = resolveJwtAlgorithm(env.get("JWT_ALGORITHM"));
    this.expiresTime = parsePositiveLong(env.get("JWT_EXPIRES_TIME"), DEFAULT_EXPIRES_TIME);
    this.refreshTime = parsePositiveLong(env.get("JWT_REFRESH_TIME"), DEFAULT_REFRESH_TIME);
    String priv = normalizePem(env.get("JWT_PRIVATE_KEY"));
    String pub = normalizePem(env.get("JWT_PUBLIC_KEY"));
    if (pub == null && priv != null && priv.contains("BEGIN ")) {
      pub = derivePublicKey(priv).orElse(null);
    }
    this.defaultPrivateKey = priv;
    this.defaultPublicKey = pub;
  }

  public static String resolveJwtAlgorithm(String raw) {
    if (raw == null || raw.isEmpty()) return "RS256";
    if (VALID_JWT_ALGORITHMS.contains(raw)) return raw;
    System.getLogger(Jwt.class.getName())
        .log(
            System.Logger.Level.WARNING,
            "JWT_ALGORITHM is set to \""
                + raw
                + "\", which is not a supported JWT algorithm. Falling back to RS256. Supported values: "
                + String.join(", ", VALID_JWT_ALGORITHMS)
                + ".");
    return "RS256";
  }

  private static long parsePositiveLong(String raw, long fallback) {
    if (raw == null || raw.isBlank()) return fallback;
    try {
      long v = Long.parseLong(raw.trim());
      return v > 0 ? v : fallback;
    } catch (NumberFormatException ignored) {
      return fallback;
    }
  }

  public static String normalizePem(String value) {
    if (value == null || value.isEmpty()) return null;
    if (value.contains("\\n") && !value.contains("\n")) {
      return value.replace("\\n", "\n");
    }
    return value;
  }

  public static KeyPairPem generateKeyPairSync() {
    try {
      var gen = KeyPairGenerator.getInstance("RSA");
      gen.initialize(2048);
      var pair = gen.generateKeyPair();
      return new KeyPairPem(
          toPem("PUBLIC KEY", pair.getPublic().getEncoded()),
          toPem("PRIVATE KEY", pair.getPrivate().getEncoded()));
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("Failed to generate RSA key pair", e);
    }
  }

  public static String toPem(String type, byte[] der) {
    String b64 = Base64.getMimeEncoder(64, new byte[] {'\n'}).encodeToString(der);
    return "-----BEGIN " + type + "-----\n" + b64 + "\n-----END " + type + "-----\n";
  }

  public static byte[] decodePem(String pem) {
    String body =
        normalizePem(pem)
            .replaceAll("-----BEGIN [A-Z0-9 ]+-----", "")
            .replaceAll("-----END [A-Z0-9 ]+-----", "")
            .replaceAll("\\s+", "");
    return Base64.getDecoder().decode(body);
  }

  public static Optional<String> derivePublicKey(String privatePem) {
    try {
      byte[] der = decodePem(privatePem);
      var factory = KeyFactory.getInstance("RSA");
      PrivateKey priv = factory.generatePrivate(new PKCS8EncodedKeySpec(der));
      if (priv instanceof RSAPrivateCrtKey crt) {
        PublicKey pub =
            factory.generatePublic(new RSAPublicKeySpec(crt.getModulus(), crt.getPublicExponent()));
        return Optional.of(toPem("PUBLIC KEY", pub.getEncoded()));
      }
      return Optional.empty();
    } catch (Exception ignored) {
      return Optional.empty();
    }
  }

  public static KeyPairPem writeKeys(Path outputDir) throws IOException {
    var pair = generateKeyPairSync();
    Files.createDirectories(outputDir);
    try {
      Files.setPosixFilePermissions(
          outputDir,
          Set.of(
              PosixFilePermission.OWNER_READ,
              PosixFilePermission.OWNER_WRITE,
              PosixFilePermission.OWNER_EXECUTE));
    } catch (UnsupportedOperationException | IOException ignored) {
      // best effort on filesystems without POSIX permissions
    }
    Path privFile = outputDir.resolve("jwt_private_key.pem");
    Files.writeString(privFile, pair.privateKey());
    try {
      Files.setPosixFilePermissions(
          privFile, Set.of(PosixFilePermission.OWNER_READ, PosixFilePermission.OWNER_WRITE));
    } catch (UnsupportedOperationException | IOException ignored) {
      // best effort
    }
    Files.writeString(outputDir.resolve("jwt_public_key.pem"), pair.publicKey());
    return pair;
  }

  public String algorithm() {
    return algorithm;
  }

  public long expiresTime() {
    return expiresTime;
  }

  public long refreshTime() {
    return refreshTime;
  }

  public void setDefaultKeys(String privateKey, String publicKey) {
    this.defaultPrivateKey = normalizePem(privateKey);
    String pub = normalizePem(publicKey);
    if (pub == null
        && this.defaultPrivateKey != null
        && this.defaultPrivateKey.contains("BEGIN ")) {
      pub = derivePublicKey(this.defaultPrivateKey).orElse(null);
    }
    this.defaultPublicKey = pub;
  }

  public String sign(Map<String, Object> payload) {
    return sign(payload, SignOptions.defaults(), defaultPrivateKey);
  }

  public String sign(Map<String, Object> payload, SignOptions options) {
    return sign(payload, options, defaultPrivateKey);
  }

  public String sign(Map<String, Object> payload, SignOptions options, String privateKey) {
    SignOptions opts = options == null ? SignOptions.defaults() : options;
    String alg = opts.algorithm() != null ? opts.algorithm() : algorithm;
    Object exp = opts.expiresIn() != null ? opts.expiresIn() : expiresTime;
    var merged =
        new SignOptions(
            alg,
            exp,
            opts.notBefore(),
            opts.audience(),
            opts.issuer(),
            opts.jwtid(),
            opts.subject(),
            opts.noTimestamp(),
            opts.header());
    return getProvider().sign(payload, merged, privateKey != null ? privateKey : defaultPrivateKey);
  }

  public Object verify(String token) {
    return verify(token, VerifyOptions.defaults(), defaultPublicKey);
  }

  public Object verify(String token, VerifyOptions options) {
    return verify(token, options, defaultPublicKey);
  }

  public Object verify(String token, VerifyOptions options, String publicKey) {
    VerifyOptions opts = options == null ? VerifyOptions.defaults() : options;
    List<String> algs = opts.algorithms() != null ? opts.algorithms() : List.of(algorithm);
    var merged =
        new VerifyOptions(
            algs,
            opts.audience(),
            opts.issuer(),
            opts.subject(),
            opts.jwtid(),
            opts.maxAge(),
            opts.clockTolerance(),
            opts.complete());
    return getProvider().verify(token, merged, publicKey != null ? publicKey : defaultPublicKey);
  }

  public Object decode(String token) {
    return decode(token, DecodeOptions.defaults());
  }

  public Object decode(String token, DecodeOptions options) {
    return getProvider().decode(token, options);
  }
}
