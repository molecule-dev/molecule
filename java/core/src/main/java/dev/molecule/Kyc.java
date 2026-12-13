package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-kyc. */
public final class Kyc extends RequiredBond<Kyc.Provider> {
  public record CreateKycSessionOptions(
      String userId, String type, String returnUrl, Map<String, String> metadata) {}

  public record KycSession(String sessionId, String url, Double expiresAt) {}

  public record KycSessionStatus(
      String sessionId, String status, String type, String lastErrorCode, String lastErrorReason) {}

  public record KycWebhookEvent(
      String type,
      String sessionId,
      String userId,
      String verificationType,
      Map<String, String> metadata,
      String lastErrorCode,
      String lastErrorReason,
      Map<String, Object> raw) {}

  public interface Provider {
    KycSession createVerificationSession(CreateKycSessionOptions options);

    KycSessionStatus getVerificationStatus(String sessionId);

    KycSessionStatus cancelVerificationSession(String sessionId);

    KycWebhookEvent processWebhook(Map<String, Object> headers, Object body);
  }

  private final BondRegistry registry;

  public Kyc(BondRegistry registry) {
    super(
        registry,
        "kyc",
        Provider.class,
        "KYC provider not configured. Bond one first using bond('kyc', provider).",
        false);
    this.registry = registry;
  }

  public Optional<Provider> getOptionalProvider() {
    return registry.get("kyc", Provider.class);
  }

  public KycSession createVerificationSession(CreateKycSessionOptions options) {
    return getProvider().createVerificationSession(options);
  }

  public KycSessionStatus getVerificationStatus(String sessionId) {
    return getProvider().getVerificationStatus(sessionId);
  }

  public KycSessionStatus cancelVerificationSession(String sessionId) {
    return getProvider().cancelVerificationSession(sessionId);
  }

  public KycWebhookEvent processWebhook(Map<String, Object> headers, Object body) {
    return getProvider().processWebhook(headers, body);
  }
}
