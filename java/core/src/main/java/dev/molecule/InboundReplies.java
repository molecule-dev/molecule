package dev.molecule;

import dev.molecule.EmailsInbound.*;
import java.io.*;
import java.util.*;

public final class InboundReplies {
  private InboundReplies() {}

  public static InboundEmailReplyResult send(
      BondRegistry registry, InboundEmail email, InboundEmailReply reply) {
    String from =
        reply.from() != null ? reply.from() : email.to().isEmpty() ? null : email.to().getFirst();
    if (from == null || from.isEmpty())
      throw new IllegalArgumentException(
          "Cannot dispatch inbound reply: no `from` address was supplied and the original email has no recipient to fall back to.");
    var headers = new LinkedHashMap<String, String>();
    if (email.messageId() != null) {
      headers.put("In-Reply-To", "<" + email.messageId() + ">");
      var refs = new StringJoiner(" ");
      if (email.references() != null)
        for (var reference : email.references()) refs.add("<" + reference + ">");
      headers.put("References", refs.add("<" + email.messageId() + ">").toString());
    }
    if (reply.headers() != null) headers.putAll(reply.headers());
    var files = new ArrayList<Emails.Attachment>();
    if (reply.attachments() != null)
      for (var file : reply.attachments())
        files.add(
            new Emails.Attachment(
                file.name(),
                new ByteArrayInputStream(Base64.getDecoder().decode(file.contentBase64())),
                file.contentType(),
                null,
                file.contentId()));
    var m =
        new Emails.Message(
            new Emails.Address(null, from),
            List.of(new Emails.Address(null, email.from())),
            List.of(),
            List.of(),
            null,
            Objects.requireNonNullElse(reply.subject(), "Re: " + email.subject()),
            reply.textBody(),
            reply.htmlBody(),
            files,
            null,
            null,
            null,
            headers);
    try {
      return new InboundEmailReplyResult(
          Objects.toString(new Emails(registry).sendMail(m).messageId(), ""));
    } catch (IOException ex) {
      throw new UncheckedIOException(ex);
    }
  }
}
