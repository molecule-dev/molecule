package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-compliance. */
public final class Compliance extends RequiredBond<Compliance.Provider> {
  public record ComplianceConfig(
      Double retentionDays, Boolean autoPurge, List<String> categories) {}

  public record UserDataExport(
      String userId,
      java.time.Instant exportedAt,
      String format,
      Map<String, Object> data,
      List<String> categories) {}

  public record DeletionOptions(
      List<String> categories, Boolean retainLegalObligations, String reason) {}

  public record DeletionResult(
      String userId,
      String status,
      List<String> deletedCategories,
      List<String> retainedCategories,
      java.time.Instant requestedAt,
      java.time.Instant completedAt) {}

  public record ConsentEntry(
      String purpose, Boolean granted, java.time.Instant updatedAt, String legalBasis) {}

  public record ConsentRecord(
      String userId, List<ConsentEntry> consents, java.time.Instant updatedAt) {}

  public record ConsentUpdate(String purpose, Boolean granted, String legalBasis) {}

  public record ProcessingLogEntry(
      String id,
      String userId,
      String activity,
      String category,
      String legalBasis,
      String processor,
      java.time.Instant timestamp,
      Map<String, Object> details) {}

  public interface Provider {
    UserDataExport exportUserData(String userId, String format);

    DeletionResult deleteUserData(String userId, DeletionOptions options);

    ConsentRecord getConsent(String userId);

    void setConsent(String userId, ConsentUpdate consent);

    List<ProcessingLogEntry> getDataProcessingLog(String userId);
  }

  public Compliance(BondRegistry registry) {
    super(
        registry,
        "compliance",
        Provider.class,
        "Compliance provider not configured. Call setProvider() first.",
        true);
  }

  public UserDataExport exportUserData(String userId, String format) {
    return getProvider().exportUserData(userId, format);
  }

  public DeletionResult deleteUserData(String userId, DeletionOptions options) {
    return getProvider().deleteUserData(userId, options);
  }

  public ConsentRecord getConsent(String userId) {
    return getProvider().getConsent(userId);
  }

  public void setConsent(String userId, ConsentUpdate consent) {
    getProvider().setConsent(userId, consent);
  }

  public List<ProcessingLogEntry> getDataProcessingLog(String userId) {
    return getProvider().getDataProcessingLog(userId);
  }
}
