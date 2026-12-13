package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-emails-inbound. */
public final class EmailsInbound extends RequiredBond<EmailsInbound.Provider> {
  public record InboundEmailAttachment(
      String name, String contentType, String contentBase64, Double sizeBytes, String contentId) {}

  public record InboundEmail(
      String id,
      String from,
      List<String> to,
      List<String> cc,
      String subject,
      String textBody,
      String htmlBody,
      List<InboundEmailAttachment> attachments,
      Map<String, Object> headers,
      java.time.Instant receivedAt,
      String messageId,
      String inReplyTo,
      List<String> references) {}

  public record InboundEmailReply(
      String subject,
      String textBody,
      String htmlBody,
      List<InboundEmailAttachment> attachments,
      String from,
      Map<String, String> headers) {}

  public record InboundEmailReplyResult(String id) {}

  public interface Provider {
    InboundEmail parseWebhookPayload(Map<String, Object> headers, Object body);

    Boolean verifySignature(Map<String, Object> headers, Object body);
  }

  public interface ReplyProvider extends Provider {
    InboundEmailReplyResult replyTo(InboundEmail email, InboundEmailReply reply);

    Boolean supportsReply();
  }

  public EmailsInbound(BondRegistry registry) {
    super(
        registry,
        "emails-inbound",
        Provider.class,
        "Inbound-emails provider not configured. Bond one first using bond('emails-inbound', provider).",
        true);
  }

  public InboundEmail parseWebhookPayload(Map<String, Object> headers, Object body) {
    return getProvider().parseWebhookPayload(headers, body);
  }

  public Boolean verifySignature(Map<String, Object> headers, Object body) {
    return getProvider().verifySignature(headers, body);
  }

  public InboundEmailReplyResult replyTo(InboundEmail email, InboundEmailReply reply) {
    if (getProvider() instanceof ReplyProvider provider && provider.supportsReply())
      return provider.replyTo(email, reply);
    throw new UnsupportedOperationException(
        "Bonded inbound-emails provider does not support reply dispatch. Use the outbound @molecule/api-emails bond instead.");
  }

  public Boolean supportsReply() {
    return getProvider() instanceof ReplyProvider provider && provider.supportsReply();
  }
}
