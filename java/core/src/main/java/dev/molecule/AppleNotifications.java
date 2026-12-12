package dev.molecule;

import static java.nio.charset.StandardCharsets.US_ASCII;

import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.security.*;
import java.security.cert.*;
import java.security.interfaces.ECPublicKey;
import java.security.spec.*;
import java.time.*;
import java.time.format.*;
import java.util.*;

/** Verify the outer notification and every nested transaction against a pinned root. */
public final class AppleNotifications {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final DateTimeFormatter ISO =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private final X509Certificate root;
  private final String bundle;
  private final boolean sandbox;
  private final Clock clock;

  private static X509Certificate certificate(InputStream in) throws CertificateException {
    return (X509Certificate) CertificateFactory.getInstance("X.509").generateCertificate(in);
  }

  private static X509Certificate anchor() {
    try (var in = AppleNotifications.class.getResourceAsStream("apple-root-g3.pem")) {
      var cert = certificate(Objects.requireNonNull(in));
      if (!HexFormat.of()
          .formatHex(MessageDigest.getInstance("SHA-256").digest(cert.getEncoded()))
          .equals("63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179"))
        throw new SecurityException("Invalid Apple trust anchor");
      return cert;
    } catch (IOException | GeneralSecurityException ex) {
      throw new IllegalStateException("Cannot load Apple Root CA G3", ex);
    }
  }

  public AppleNotifications(String bundle, boolean sandbox, Clock clock) {
    this(bundle, sandbox, clock, anchor());
  }

  AppleNotifications(String bundle, boolean sandbox, Clock clock, X509Certificate root) {
    this.root = root;
    this.bundle = bundle;
    this.sandbox = sandbox;
    this.clock = clock;
  }

  private static void require(boolean valid) throws GeneralSecurityException {
    if (!valid)
      throw new GeneralSecurityException("Invalid App Store signature or certificate chain");
  }

  private static X509Certificate cert(JsonNode value) throws GeneralSecurityException {
    require(value.isTextual() && value.textValue().length() <= 16384);
    return certificate(new ByteArrayInputStream(Base64.getDecoder().decode(value.asText())));
  }

  private static void purpose(X509Certificate certificate, boolean authority, String oid)
      throws GeneralSecurityException {
    var usage = certificate.getKeyUsage();
    int bit = authority ? 5 : 0;
    require(
        (certificate.getBasicConstraints() >= 0) == authority
            && usage != null
            && usage.length > bit
            && usage[bit]
            && (oid == null || certificate.getExtensionValue(oid) != null));
  }

  public JsonNode decodeAndVerifyJWS(String compact) throws GeneralSecurityException, IOException {
    try {
      require(compact != null && compact.length() <= 1048576);
      var parts = compact.split("\\.", -1);
      require(parts.length == 3);
      var decoder = Base64.getUrlDecoder();
      var header = JSON.readTree(decoder.decode(parts[0]));
      var chain = header.path("x5c");
      require(
          "ES256".equals(header.path("alg").textValue())
              && chain.isArray()
              && (chain.size() == 2 || chain.size() == 3));
      var leaf = cert(chain.get(0));
      var issuer = cert(chain.get(1));
      if (chain.size() == 3) require(root.equals(cert(chain.get(2))));
      for (var c : List.of(leaf, issuer, root)) c.checkValidity(Date.from(clock.instant()));
      require(
          leaf.getIssuerX500Principal().equals(issuer.getSubjectX500Principal())
              && issuer.getIssuerX500Principal().equals(root.getSubjectX500Principal()));
      leaf.verify(issuer.getPublicKey());
      issuer.verify(root.getPublicKey());
      purpose(leaf, false, "1.2.840.113635.100.6.11.1");
      purpose(issuer, true, "1.2.840.113635.100.6.2.1");
      purpose(root, true, null);
      var params = AlgorithmParameters.getInstance("EC");
      params.init(new ECGenParameterSpec("secp256r1"));
      require(
          leaf.getPublicKey() instanceof ECPublicKey ec
              && ec.getParams()
                  .getCurve()
                  .equals(params.getParameterSpec(ECParameterSpec.class).getCurve()));
      var verifier = Signature.getInstance("SHA256withECDSAinP1363Format");
      verifier.initVerify(leaf);
      verifier.update((parts[0] + "." + parts[1]).getBytes(US_ASCII));
      byte[] signature = decoder.decode(parts[2]);
      require(signature.length == 64 && verifier.verify(signature));
      return JSON.readTree(decoder.decode(parts[1]));
    } catch (IllegalArgumentException ex) {
      throw new GeneralSecurityException("Malformed App Store token", ex);
    }
  }

  private JsonNode verified(String token) {
    try {
      return decodeAndVerifyJWS(token);
    } catch (IOException | GeneralSecurityException invalid) {
      return null;
    }
  }

  public Payments.ParsedNotification parseV2Notification(String signed) {
    var payload = verified(signed);
    if (payload == null || bundle == null || bundle.isEmpty()) return null;
    var name = payload.path("notificationType").asText("");
    if (name.isEmpty() || name.equals("TEST") || name.equals("CONSUMPTION_REQUEST")) return null;
    var data = payload.path("data");
    var env = data.path("environment").textValue();
    if (!bundle.equals(data.path("bundleId").textValue())
        || !("Production".equals(env) || sandbox && "Sandbox".equals(env))) return null;
    var tx = verified(data.path("signedTransactionInfo").textValue());
    if (tx == null
        || !bundle.equals(tx.path("bundleId").textValue())
        || !env.equals(tx.path("environment").textValue())) return null;
    String id = tx.path("originalTransactionId").asText("");
    if (id.isEmpty()) id = tx.path("transactionId").asText("");
    String product = tx.path("productId").asText("");
    if (id.isEmpty() || product.isEmpty()) return null;
    var type = ApplePurchases.subscriptionEvent(name);
    var expiry = tx.path("expiresDate");
    boolean has = expiry.isNumber() && Math.abs(expiry.asDouble()) <= 8.64e15;
    if (type.equals("renewed")
            && (!has
                || expiry.asDouble() <= clock.millis()
                || tx.path("revocationDate").asLong() != 0)
        || type.equals("expired") && has && expiry.asDouble() > clock.millis()) return null;
    Boolean auto = null;
    if (data.hasNonNull("signedRenewalInfo")) {
      var r = verified(data.get("signedRenewalInfo").textValue());
      if (r != null
          && (!r.has("originalTransactionId")
              || id.equals(r.path("originalTransactionId").textValue()))
          && (!r.has("environment") || env.equals(r.path("environment").textValue()))) {
        var status = r.path("autoRenewStatus");
        if (status.isNumber() && (status.asDouble() == 0 || status.asDouble() == 1))
          auto = status.asInt() == 1;
      }
    }
    return new Payments.ParsedNotification(
        id, product, type, has ? ISO.format(Instant.ofEpochMilli(expiry.asLong())) : null, auto);
  }
}
