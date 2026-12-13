package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-esign. */
public final class Esign extends RequiredBond<Esign.Provider> {
  public record Signer(String name, String email, String role) {}

  public record SignerWithStatus(
      String name, String email, String role, String status, String signedAt) {}

  public record CreateSignatureRequestInput(
      String title, List<Signer> signers, Object document, List<String> ccs, String message) {}

  public record SignatureRequest(
      String id, String status, List<SignerWithStatus> signers, String signedAt) {}

  public record EsignWebhookEvent(
      String type, String signatureRequestId, String signerEmail, Object raw) {}

  public interface Provider {
    SignatureRequest createSignatureRequest(CreateSignatureRequestInput input);

    SignatureRequest getSignatureRequest(String id);

    void cancelSignatureRequest(String id);

    byte[] getSignedDocument(String id);

    EsignWebhookEvent processWebhook(Map<String, Object> headers, Object body);
  }

  public Esign(BondRegistry registry) {
    super(
        registry,
        "esign",
        Provider.class,
        "E-signature provider not configured. Bond one first using bond('esign', provider).",
        true);
  }

  public SignatureRequest createSignatureRequest(CreateSignatureRequestInput input) {
    return getProvider().createSignatureRequest(input);
  }

  public SignatureRequest getSignatureRequest(String id) {
    return getProvider().getSignatureRequest(id);
  }

  public void cancelSignatureRequest(String id) {
    getProvider().cancelSignatureRequest(id);
  }

  public byte[] getSignedDocument(String id) {
    return getProvider().getSignedDocument(id);
  }

  public EsignWebhookEvent processWebhook(Map<String, Object> headers, Object body) {
    return getProvider().processWebhook(headers, body);
  }
}
