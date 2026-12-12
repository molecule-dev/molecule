package dev.molecule;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.nio.file.*;
import java.security.*;
import java.security.interfaces.*;
import java.security.spec.*;
import java.util.*;
import org.springframework.core.env.Environment;

public final class RsaSessionTokens implements SessionTokens {
  private static final ObjectMapper JSON =
      new ObjectMapper()
          .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
          .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
  private static final Base64.Encoder ENCODE = Base64.getUrlEncoder().withoutPadding();
  private static final Base64.Decoder DECODE = Base64.getUrlDecoder();
  private final PrivateKey signing;
  private final PublicKey verifying;

  public RsaSessionTokens(KeyPair pair) {
    if (!(pair.getPublic() instanceof RSAPublicKey pub)
        || !(pair.getPrivate() instanceof RSAPrivateKey priv)
        || pub.getModulus().bitLength() < 2048
        || !pub.getModulus().equals(priv.getModulus()))
      throw new IllegalArgumentException("Expected a matching RSA key pair of at least 2048 bits");
    signing = pair.getPrivate();
    verifying = pair.getPublic();
  }

  private static byte[] pem(String text, String label) {
    return Base64.getDecoder()
        .decode(
            text.replace("\\n", "\n")
                .replace("-----BEGIN " + label + " KEY-----", "")
                .replace("-----END " + label + " KEY-----", "")
                .replaceAll("\\s", ""));
  }

  public static RsaSessionTokens load(Environment env)
      throws GeneralSecurityException, IOException {
    if (!"RS256".equals(env.getProperty("JWT_ALGORITHM", "RS256")))
      throw new IllegalArgumentException("This session provider requires RS256");
    boolean production =
        env.matchesProfiles("prod", "production")
            || "production".equals(env.getProperty("NODE_ENV"));
    String mode = env.getProperty("NODE_ENV", production ? "production" : "development");
    if (!mode.matches("[A-Za-z0-9_-]+")) throw new IllegalArgumentException("Invalid NODE_ENV");
    var dir = Path.of(env.getProperty("JWT_KEYS_DIR", ".keys")).resolve(mode);
    String privatePem = env.getProperty("JWT_PRIVATE_KEY");
    String publicPem = env.getProperty("JWT_PUBLIC_KEY");
    if (privatePem == null
        && publicPem == null
        && !Files.exists(dir.resolve("jwt_private_key.pem"))
        && !Files.exists(dir.resolve("jwt_public_key.pem"))) {
      if (production) throw new IllegalStateException("JWT_PRIVATE_KEY is required in production");
      var generator = KeyPairGenerator.getInstance("RSA");
      generator.initialize(2048);
      return new RsaSessionTokens(generator.generateKeyPair());
    }
    if (privatePem == null) privatePem = Files.readString(dir.resolve("jwt_private_key.pem"));
    if (publicPem == null) publicPem = Files.readString(dir.resolve("jwt_public_key.pem"));
    var factory = KeyFactory.getInstance("RSA");
    return new RsaSessionTokens(
        new KeyPair(
            factory.generatePublic(new X509EncodedKeySpec(pem(publicPem, "PUBLIC"))),
            factory.generatePrivate(new PKCS8EncodedKeySpec(pem(privatePem, "PRIVATE")))));
  }

  private static String encode(Object value) throws IOException {
    return ENCODE.encodeToString(JSON.writeValueAsBytes(value));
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

  @Override
  public String sign(Claims claims) {
    if (!valid(claims)) throw new IllegalArgumentException("Invalid session claims");
    try {
      var header = JSON.createObjectNode().put("alg", "RS256").put("typ", "JWT");
      String data = encode(header) + "." + encode(claims);
      var signature = Signature.getInstance("SHA256withRSA");
      signature.initSign(signing);
      signature.update(data.getBytes(java.nio.charset.StandardCharsets.US_ASCII));
      return data + "." + ENCODE.encodeToString(signature.sign());
    } catch (IOException | GeneralSecurityException error) {
      throw new IllegalStateException("Cannot sign session", error);
    }
  }

  @Override
  public Optional<Claims> verify(String token, long now) {
    if (token == null || token.length() > 8192) return Optional.empty();
    String[] parts = token.split("\\.", -1);
    if (parts.length != 3) return Optional.empty();
    try {
      var signature = Signature.getInstance("SHA256withRSA");
      signature.initVerify(verifying);
      signature.update(
          (parts[0] + "." + parts[1]).getBytes(java.nio.charset.StandardCharsets.US_ASCII));
      var bytes = DECODE.decode(parts[2]);
      if (!signature.verify(bytes) || !ENCODE.encodeToString(bytes).equals(parts[2]))
        return Optional.empty();
      var header = JSON.readTree(DECODE.decode(parts[0]));
      if (header == null || !"RS256".equals(header.path("alg").textValue()) || header.has("crit"))
        return Optional.empty();
      var body = JSON.readTree(DECODE.decode(parts[1]));
      if (body == null
          || !body.path("exp").isIntegralNumber()
          || !body.path("iat").isIntegralNumber()
          || !body.path("exp").canConvertToLong()
          || !body.path("iat").canConvertToLong()) return Optional.empty();
      if (body.has("nbf") && (!body.path("nbf").isNumber() || body.path("nbf").asDouble() > now))
        return Optional.empty();
      var c =
          new Claims(
              body.path("id").textValue(),
              body.path("userId").textValue(),
              body.path("deviceId").textValue(),
              body.path("iat").longValue(),
              body.path("exp").longValue());
      return valid(c) && c.exp() > now ? Optional.of(c) : Optional.empty();
    } catch (IOException | IllegalArgumentException | SignatureException invalid) {
      return Optional.empty();
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("Cannot verify session", e);
    }
  }
}
