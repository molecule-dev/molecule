package dev.molecule;

import java.io.IOException;
import java.util.*;

public final class Emails {
  public record Address(String name, String address) {}

  public record Attachment(
      String filename,
      java.io.InputStream content,
      String contentType,
      String encoding,
      String cid) {}

  public record Message(
      Address from,
      List<Address> to,
      List<Address> cc,
      List<Address> bcc,
      Address replyTo,
      String subject,
      String text,
      String html,
      List<Attachment> attachments,
      String subjectKey,
      String textKey,
      String htmlKey,
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_EMPTY)
          Map<String, String> headers) {
    public Message(
        Address from,
        List<Address> to,
        List<Address> cc,
        List<Address> bcc,
        Address replyTo,
        String subject,
        String text,
        String html,
        List<Attachment> attachments,
        String subjectKey,
        String textKey,
        String htmlKey) {
      this(
          from,
          to,
          cc,
          bcc,
          replyTo,
          subject,
          text,
          html,
          attachments,
          subjectKey,
          textKey,
          htmlKey,
          Map.of());
    }

    public Message(String from, String to, String subject, String text) {
      this(
          new Address(null, from),
          List.of(new Address(null, to)),
          List.of(),
          List.of(),
          null,
          subject,
          text,
          null,
          List.of(),
          null,
          null,
          null);
    }
  }

  public record Result(
      List<String> accepted, List<String> rejected, String messageId, String response) {}

  @FunctionalInterface
  public interface Transport {
    Result sendMail(Message message) throws IOException;
  }

  private final RequiredBond<Transport> provider;

  public Emails(BondRegistry registry) {
    provider = new RequiredBond<>(registry, "email", Transport.class);
  }

  public void setTransport(Transport transport) {
    provider.setProvider(transport);
  }

  public Transport getTransport() {
    try {
      return provider.getProvider();
    } catch (IllegalStateException ex) {
      throw new IllegalStateException(
          "Email transport not configured. Call setTransport() first.", ex);
    }
  }

  public boolean hasTransport() {
    return provider.hasProvider();
  }

  public Result sendMail(Message message) throws IOException {
    return getTransport().sendMail(message);
  }
}
