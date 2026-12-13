package dev.molecule;

import jakarta.mail.*;
import jakarta.mail.internet.InternetAddress;
import java.io.*;
import java.util.*;

record EmailMime(String from, List<String> recipients, byte[] content, String messageId) {
  private static String checked(String header) throws IOException {
    if (header == null || header.contains("\r") || header.contains("\n") || header.indexOf(0) >= 0)
      throw new IOException("Sendmail requires valid envelope addresses.");
    return header;
  }

  private static String display(Emails.Address item) throws IOException {
    var raw = checked(item.address());
    if (raw.strip().matches("^\"?-.*") || !raw.equals(raw.strip()))
      throw new IOException("Sendmail requires valid envelope addresses.");
    try {
      var a = new InternetAddress(raw, true);
      a.validate();
      if (!a.getAddress().equals(raw))
        throw new IOException("Sendmail requires valid envelope addresses.");
      if (item.name() != null) a.setPersonal(checked(item.name()), "UTF-8");
      return a.toString();
    } catch (jakarta.mail.internet.AddressException e) {
      throw new IOException("Sendmail requires valid envelope addresses.");
    }
  }

  private static List<String> recipients(List<Emails.Address> values, Set<String> to)
      throws IOException {
    var list = new ArrayList<String>();
    if (values != null)
      for (var a : values) {
        list.add(display(a));
        to.add(a.address());
      }
    return list;
  }

  static EmailMime compose(Emails.Message m) throws IOException {
    return compose(m, "Sendmail");
  }

  static EmailMime compose(Emails.Message m, String provider) throws IOException {
    var accepted = new LinkedHashSet<String>();
    var from = display(m.from());
    var to = recipients(m.to(), accepted);
    var cc = recipients(m.cc(), accepted);
    recipients(m.bcc(), accepted);
    if (accepted.isEmpty()) throw new IOException(provider + " requires valid envelope addresses.");
    var files = new ArrayList<Smtp.Attachment>();
    if (m.attachments() != null)
      for (var item : m.attachments())
        files.add(
            new Smtp.Attachment(
                checked(item.filename()),
                item.content().readAllBytes(),
                null,
                item.contentType() == null ? null : checked(item.contentType()),
                item.cid() == null ? null : checked(item.cid())));
    var headers = new LinkedHashMap<String, List<String>>();
    if (m.headers() != null)
      for (var entry : m.headers().entrySet()) {
        var name = entry.getKey();
        if (!name.matches("(?i)in-reply-to|references|x-[a-z0-9-]+"))
          throw new IOException("Unsupported mail header");
        headers.put(name, List.of(checked(entry.getValue())));
      }
    var message =
        new Smtp.Message(
            from,
            to,
            cc,
            List.of(),
            m.subject(),
            m.text(),
            m.html(),
            m.replyTo() == null ? null : display(m.replyTo()),
            files,
            headers);
    var bytes = new ByteArrayOutputStream();
    String id;
    try {
      var mime = Smtp.Client.compose(Session.getInstance(new Properties()), message);
      mime.writeTo(bytes);
      id = mime.getMessageID();
    } catch (MessagingException e) {
      throw new IOException(provider + " could not queue the message.");
    }
    return new EmailMime(from, List.copyOf(accepted), bytes.toByteArray(), id);
  }
}
