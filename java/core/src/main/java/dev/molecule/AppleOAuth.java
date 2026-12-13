package dev.molecule;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import dev.molecule.OAuth.*;
import java.io.IOException;
import java.math.BigInteger;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.security.spec.*;
import java.time.Clock;
import java.util.*;

public final class AppleOAuth implements Verifier {
  private static final String ISSUER = "https://appleid.apple.com";
  private static final ObjectMapper JSON =
      new ObjectMapper()
          .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
          .enable(com.fasterxml.jackson.core.JsonParser.Feature.STRICT_DUPLICATE_DETECTION);
  private final Http http;
  private final Clock clock;
  private final String team, client, kid, key, origin;
  private long expires;
  private Map<String, Map<?, ?>> cache = Map.of();

  public AppleOAuth(Map<String, String> env, Http http, Clock clock) {
    this.http = http;
    this.clock = clock;
    team = env.get("OAUTH_APPLE_TEAM_ID");
    client = env.get("OAUTH_APPLE_CLIENT_ID");
    kid = env.get("OAUTH_APPLE_KEY_ID");
    key = env.get("OAUTH_APPLE_PRIVATE_KEY");
    origin = env.getOrDefault("APP_ORIGIN", "");
  }

  private static String base64(byte[] bytes) {
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
  }

  private static byte[] decode(String text) {
    return Base64.getUrlDecoder().decode(text);
  }

  private static String encode(String text) {
    return URLEncoder.encode(text, StandardCharsets.UTF_8);
  }

  public String createAppleClientSecret(long lifetimeSeconds) throws IOException {
    if (team == null
        || client == null
        || kid == null
        || key == null
        || team.isEmpty()
        || client.isEmpty()
        || kid.isEmpty()
        || key.isEmpty())
      throw new IOException(
          "Apple client secret requires teamId, clientId, keyId, and privateKey.");
    if (lifetimeSeconds <= 0 || lifetimeSeconds > 15777000)
      throw new IOException("Apple client secret lifetimeSeconds must be > 0 and <= 15777000.");
    try {
      long now = clock.instant().getEpochSecond();
      var privateKey =
          KeyFactory.getInstance("EC")
              .generatePrivate(
                  new PKCS8EncodedKeySpec(
                      Base64.getDecoder()
                          .decode(
                              key.replace("\\n", "\n")
                                  .replaceAll("-----(BEGIN|END) PRIVATE KEY-----", "")
                                  .replaceAll("\\s", ""))));
      if (!(privateKey instanceof java.security.interfaces.ECPrivateKey ec)
          || ec.getParams().getCurve().getField().getFieldSize() != 256)
        throw new InvalidKeyException();
      String unsigned =
          base64(JSON.writeValueAsBytes(Map.of("typ", "JWT", "alg", "ES256", "kid", kid)))
              + "."
              + base64(
                  JSON.writeValueAsBytes(
                      Map.of(
                          "iss",
                          team,
                          "iat",
                          now,
                          "exp",
                          now + lifetimeSeconds,
                          "aud",
                          ISSUER,
                          "sub",
                          client)));
      var signer = Signature.getInstance("SHA256withECDSAinP1363Format");
      signer.initSign(privateKey);
      signer.update(unsigned.getBytes(StandardCharsets.US_ASCII));
      return unsigned + "." + base64(signer.sign());
    } catch (GeneralSecurityException | IllegalArgumentException ex) {
      throw new IOException("Failed to sign Apple client-secret JWT.");
    }
  }

  private synchronized Map<String, Map<?, ?>> keys(boolean refresh)
      throws IOException, InterruptedException {
    if (!refresh && clock.millis() < expires) return cache;
    var response =
        http.get(
            ISSUER + "/auth/keys",
            Map.of(
                "headers",
                Map.of("accept", "application/json"),
                "redirect",
                "error",
                "timeout",
                15000));
    if (!(response.data() instanceof Map<?, ?> object)
        || !(object.get("keys") instanceof List<?> list))
      throw new IOException("Missing Apple key set");
    Map<String, Map<?, ?>> result = new HashMap<>();
    for (var entry : list)
      if (entry instanceof Map<?, ?> item && item.get("kid") instanceof String id && !id.isEmpty())
        result.put(id, item);
    cache = result;
    expires = clock.millis() + 3600000;
    return cache;
  }

  public synchronized void resetJwksCache() {
    cache = Map.of();
    expires = 0;
  }

  public Map<String, Map<?, ?>> getAppleJwks(boolean forceRefresh) throws IOException {
    try {
      return Map.copyOf(keys(forceRefresh));
    } catch (InterruptedException ex) {
      Thread.currentThread().interrupt();
      throw new IOException("Apple JWKS fetch interrupted");
    }
  }

  public static String jwkToPem(Map<?, ?> jwk) throws IOException {
    try {
      var modulus = new BigInteger(1, decode((String) jwk.get("n")));
      var exponent = new BigInteger(1, decode((String) jwk.get("e")));
      var key =
          KeyFactory.getInstance("RSA").generatePublic(new RSAPublicKeySpec(modulus, exponent));
      String b64 = Base64.getMimeEncoder(64, new byte[] {'\n'}).encodeToString(key.getEncoded());
      return "-----BEGIN PUBLIC KEY-----\n" + b64 + "\n-----END PUBLIC KEY-----\n";
    } catch (GeneralSecurityException | RuntimeException ex) {
      throw new IOException("Invalid RSA JWK", ex);
    }
  }

  public String getAuthorizationUrl(String state, String redirectUri, String scope, String nonce) {
    var params = new StringJoiner("&");
    params.add("client_id=" + encode(Objects.requireNonNullElse(client, "")));
    params.add(
        "redirect_uri="
            + encode(redirectUri == null || redirectUri.isEmpty() ? origin : redirectUri));
    params.add("response_type=code");
    params.add("response_mode=form_post");
    params.add("scope=" + encode(scope == null || scope.isEmpty() ? "name email" : scope));
    if (state != null && !state.isEmpty()) params.add("state=" + encode(state));
    if (nonce != null && !nonce.isEmpty()) params.add("nonce=" + encode(nonce));
    return ISSUER + "/auth/authorize?" + params;
  }

  public Map<String, Object> exchangeCodeForTokens(String code, String redirectUri)
      throws IOException {
    String secret = createAppleClientSecret(300);
    String form =
        "client_id="
            + encode(client)
            + "&client_secret="
            + encode(secret)
            + "&code="
            + encode(code)
            + "&grant_type=authorization_code&redirect_uri="
            + encode(redirectUri == null || redirectUri.isEmpty() ? origin : redirectUri);
    try {
      Object data =
          http.post(
                  ISSUER + "/auth/token",
                  form,
                  Map.of(
                      "headers",
                      Map.of(
                          "accept",
                          "application/json",
                          "content-type",
                          "application/x-www-form-urlencoded"),
                      "redirect",
                      "error",
                      "timeout",
                      15000))
              .data();
      if (!(data instanceof Map<?, ?> map)) throw new IOException("Malformed Apple token response");
      var out = new LinkedHashMap<String, Object>();
      map.forEach((k, v) -> out.put(k.toString(), v));
      return out;
    } catch (InterruptedException ex) {
      Thread.currentThread().interrupt();
      throw new IOException("Apple token request interrupted");
    }
  }

  public Map<String, Object> refreshAccessToken(String refreshToken) throws IOException {
    String secret = createAppleClientSecret(300);
    String form =
        "client_id="
            + encode(client)
            + "&client_secret="
            + encode(secret)
            + "&refresh_token="
            + encode(refreshToken)
            + "&grant_type=refresh_token";
    try {
      Object data =
          http.post(
                  ISSUER + "/auth/token",
                  form,
                  Map.of(
                      "headers",
                      Map.of(
                          "accept",
                          "application/json",
                          "content-type",
                          "application/x-www-form-urlencoded"),
                      "redirect",
                      "error",
                      "timeout",
                      15000))
              .data();
      if (!(data instanceof Map<?, ?> map))
        throw new IOException("Malformed Apple refresh response");
      var out = new LinkedHashMap<String, Object>();
      map.forEach((k, v) -> out.put(k.toString(), v));
      return out;
    } catch (InterruptedException ex) {
      Thread.currentThread().interrupt();
      throw new IOException("Apple refresh request interrupted");
    }
  }

  public UserProps getUserInfo(String idToken) throws IOException {
    var claims = verifyIdToken(idToken);
    String id = (String) claims.get("sub");
    String email = claims.get("email") instanceof String value ? value : null;
    boolean verified =
        email != null
            && (Boolean.TRUE.equals(claims.get("email_verified"))
                || "true".equals(claims.get("email_verified")));
    return new UserProps(
        (email == null || email.isEmpty() ? id : email) + "@apple",
        null,
        null,
        null,
        email,
        verified,
        "apple",
        id,
        claims);
  }

  public Map<String, Object> verifyIdToken(String token) throws IOException {
    if (client == null || client.isEmpty())
      throw new IOException("OAUTH_APPLE_CLIENT_ID is not configured.");
    try {
      String[] parts = token.split("\\.", -1);
      if (parts.length != 3) throw new SignatureException();
      var header = JSON.readTree(decode(parts[0]));
      String id = header.path("kid").textValue();
      if (id == null || id.isEmpty() || !"RS256".equals(header.path("alg").textValue()))
        throw new SignatureException();
      var jwk = keys(false).get(id);
      if (jwk == null) jwk = keys(true).get(id);
      if (jwk == null
          || !"RSA".equals(jwk.get("kty"))
          || jwk.containsKey("alg") && !"RS256".equals(jwk.get("alg"))
          || jwk.containsKey("use") && !"sig".equals(jwk.get("use")))
        throw new InvalidKeyException();
      var modulus = new BigInteger(1, decode((String) jwk.get("n")));
      if (modulus.bitLength() < 2048) throw new InvalidKeyException();
      var publicKey =
          KeyFactory.getInstance("RSA")
              .generatePublic(
                  new RSAPublicKeySpec(modulus, new BigInteger(1, decode((String) jwk.get("e")))));
      var verify = Signature.getInstance("SHA256withRSA");
      verify.initVerify(publicKey);
      verify.update((parts[0] + "." + parts[1]).getBytes(StandardCharsets.US_ASCII));
      if (!verify.verify(decode(parts[2]))) throw new SignatureException();
      Map<String, Object> claims = JSON.readValue(decode(parts[1]), new TypeReference<>() {});
      var audience = claims.get("aud");
      long now = clock.instant().getEpochSecond();
      if (!ISSUER.equals(claims.get("iss"))
          || !(client.equals(audience) || audience instanceof List<?> list && list.contains(client))
          || !(claims.get("sub") instanceof String sub)
          || sub.isBlank()
          || !(claims.get("exp") instanceof Number exp)
          || !Double.isFinite(exp.doubleValue())
          || exp.doubleValue() <= now
          || !(claims.get("iat") instanceof Number iat)
          || !Double.isFinite(iat.doubleValue())
          || claims.containsKey("nbf")
              && (!(claims.get("nbf") instanceof Number nbf) || nbf.doubleValue() > now))
        throw new SignatureException();
      return claims;
    } catch (InterruptedException ex) {
      Thread.currentThread().interrupt();
      throw new IOException("Apple verification interrupted");
    } catch (GeneralSecurityException | RuntimeException | IOException ex) {
      throw new IOException("Invalid Apple ID token");
    }
  }

  public Optional<UserProps> verify(String code, String proof, String redirect) throws IOException {
    String secret = createAppleClientSecret(300);
    String form =
        "client_id="
            + encode(client)
            + "&client_secret="
            + encode(secret)
            + "&code="
            + encode(code)
            + "&grant_type=authorization_code&redirect_uri="
            + encode(redirect == null || redirect.isEmpty() ? origin : redirect);
    Object response;
    try {
      response =
          http.post(
                  ISSUER + "/auth/token",
                  form,
                  Map.of(
                      "headers",
                      Map.of(
                          "accept",
                          "application/json",
                          "content-type",
                          "application/x-www-form-urlencoded"),
                      "redirect",
                      "error",
                      "timeout",
                      15000))
              .data();
    } catch (InterruptedException ex) {
      Thread.currentThread().interrupt();
      throw new IOException("Apple token request interrupted");
    } catch (IOException | RuntimeException ex) {
      if (ex instanceof Http.Failure failure
          && failure.response != null
          && failure.response.status() == 400
          && failure.response.data() instanceof Map<?, ?> error
          && "invalid_grant".equals(error.get("error"))) return Optional.empty();
      throw new IOException("Apple token request failed");
    }
    if (!(response instanceof Map<?, ?> tokens)
        || !(tokens.get("access_token") instanceof String access)
        || access.isEmpty()
        || !(tokens.get("id_token") instanceof String token)
        || token.isEmpty()) throw new IOException("Apple token response is missing credentials");
    var claims = verifyIdToken(token);
    String id = (String) claims.get("sub"),
        email = claims.get("email") instanceof String value ? value : null;
    boolean verified =
        email != null
            && (Boolean.TRUE.equals(claims.get("email_verified"))
                || "true".equals(claims.get("email_verified")));
    return Optional.of(
        new UserProps(
            (email == null || email.isEmpty() ? id : email) + "@apple",
            null,
            null,
            null,
            email,
            verified,
            "apple",
            id,
            claims));
  }
}
