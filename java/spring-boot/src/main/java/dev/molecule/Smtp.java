package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import jakarta.activation.DataHandler;
import jakarta.mail.*;
import jakarta.mail.internet.*;
import jakarta.mail.util.ByteArrayDataSource;
import java.io.*;
import java.net.*;
import java.nio.file.*;
import java.util.*;
import org.eclipse.angus.mail.smtp.SMTPTransport;

public final class Smtp {
  public record Auth(String user, String pass, String accessToken) {
    @Override
    public String toString() {
      return "SMTP authentication [REDACTED]";
    }

    String credential() {
      return accessToken != null ? accessToken : pass;
    }
  }

  public record Config(
      String host,
      int port,
      boolean secure,
      Auth auth,
      boolean requireTLS,
      Integer connectionTimeoutMs,
      Integer socketTimeoutMs,
      Integer greetingTimeoutMs) {}

  public record Attachment(
      String filename, byte[] content, Path path, String contentType, String cid) {
    public Attachment(String filename, byte[] content, Path path, String contentType) {
      this(filename, content, path, contentType, null);
    }
  }

  public record Message(
      String from,
      List<String> to,
      List<String> cc,
      List<String> bcc,
      String subject,
      String text,
      String html,
      String replyTo,
      List<Attachment> attachments,
      Map<String, List<String>> headers) {}

  public record Result(
      String messageId, List<String> accepted, List<String> rejected, String response) {}

  public static final class Error extends IOException {
    @Serial private static final long serialVersionUID = 1L;
    public final String code;
    public final Integer responseCode;

    Error(String code, String message, Integer responseCode) {
      super(message);
      this.code = code;
      this.responseCode = responseCode;
    }

    Error(String message) {
      this("invalid-config", message, null);
    }
  }

  private static int timeout(Integer v) {
    return v == null ? 30000 : v;
  }

  public static Map<String, Object> buildTransportOptions(Config config) {
    var options = new LinkedHashMap<String, Object>();
    options.put("host", config.host());
    options.put("port", config.port());
    options.put("secure", config.secure());
    options.put("requireTLS", config.requireTLS());
    options.put("connectionTimeout", timeout(config.connectionTimeoutMs()));
    options.put("socketTimeout", timeout(config.socketTimeoutMs()));
    options.put("greetingTimeout", timeout(config.greetingTimeoutMs()));
    var a = config.auth();
    if (a != null)
      options.put(
          "auth",
          a.accessToken() != null
              ? Map.of("user", a.user(), "type", "OAuth2", "accessToken", a.accessToken())
              : Map.of("user", a.user(), "pass", a.pass()));
    return Collections.unmodifiableMap(options);
  }

  public Client connectSmtp(Config config) throws Error {
    if (config == null) throw new Error("SmtpConfig is required");
    if (config.host() == null || config.host().isEmpty())
      throw new Error("SmtpConfig.host must be a non-empty string");
    if (config.port() <= 0) throw new Error("SmtpConfig.port must be a positive number");
    var a = config.auth();
    if (a != null) {
      if (a.user() == null) throw new Error("SmtpConfig.auth.user must be a string");
      if (a.credential() == null)
        throw new Error("SmtpConfig.auth requires either `pass` or `accessToken`");
    }
    return new Client(config);
  }

  public static final class Client implements AutoCloseable {
    private final Config config;
    private final Session session;
    private final List<String> masks = new ArrayList<>();
    private volatile boolean disconnected;

    private Client(Config c) {
      config = c;
      var p = new Properties();
      p.setProperty("mail.smtp.ssl.enable", String.valueOf(c.secure()));
      p.setProperty("mail.smtp.ssl.checkserveridentity", "true");
      p.setProperty("mail.smtp.starttls.enable", String.valueOf(!c.secure()));
      p.setProperty("mail.smtp.starttls.required", String.valueOf(!c.secure() && c.requireTLS()));
      p.setProperty(
          "mail.smtp.connectiontimeout", Integer.toString(timeout(c.connectionTimeoutMs())));
      p.setProperty("mail.smtp.timeout", Integer.toString(timeout(c.socketTimeoutMs())));
      p.setProperty("mail.smtp.writetimeout", Integer.toString(timeout(c.socketTimeoutMs())));
      p.setProperty("mail.smtp.sendpartial", "true");
      var auth = c.auth();
      if (auth != null) {
        p.setProperty("mail.smtp.auth", "true");
        if (auth.accessToken() != null) p.setProperty("mail.smtp.auth.mechanisms", "XOAUTH2");
        var secret = auth.credential();
        if (!secret.isEmpty()) {
          masks.add(secret);
          for (var v :
              List.of(
                  secret,
                  "\0" + auth.user() + "\0" + secret,
                  "user=" + auth.user() + "\1auth=Bearer " + secret + "\1\1"))
            masks.add(Base64.getEncoder().encodeToString(v.getBytes(UTF_8)));
          masks.sort(Comparator.comparingInt(String::length).reversed());
        }
      }
      session = Session.getInstance(p);
    }

    String sanitize(String value) {
      String clean = Objects.toString(value, "");
      var marker = masks.stream().anyMatch("[REDACTED]"::contains) ? "" : "[REDACTED]";
      for (String s : masks) clean = clean.replace(s, marker);
      return clean;
    }

    private Error failure(Exception e, String fallback, int status) {
      var message = sanitize(Objects.toString(e.getMessage(), "SMTP error"));
      var code = fallback;
      for (Throwable cause = e; cause != null; cause = cause.getCause()) {
        if (cause instanceof AuthenticationFailedException || status == 535 || status == 530)
          return new Error(
              "auth-failed", "SMTP authentication failed.", status > 0 ? status : null);
        if (cause instanceof SocketTimeoutException) code = "timeout";
        else if (cause instanceof ConnectException
            || cause instanceof UnknownHostException
            || cause instanceof SocketException) code = "connection-failed";
        else if (cause instanceof javax.net.ssl.SSLException
            || message.toUpperCase(Locale.ROOT).contains("STARTTLS")) code = "tls-required";
      }
      return new Error(code, message, status > 0 ? status : null);
    }

    private SMTPTransport open() throws Error {
      if (disconnected) throw new Error("disconnected", "SMTP client is disconnected.", null);
      SMTPTransport transport = null;
      try {
        transport = (SMTPTransport) session.getTransport("smtp");
        var a = config.auth();
        transport.connect(
            config.host(),
            config.port(),
            a == null ? null : a.user(),
            a == null ? null : a.credential());
        return transport;
      } catch (MessagingException e) {
        var error =
            failure(e, "connection-failed", transport == null ? 0 : transport.getLastReturnCode());
        if (transport != null)
          try {
            transport.close();
          } catch (MessagingException close) {
            error.addSuppressed(failure(close, "disconnected", 0));
          }
        throw error;
      }
    }

    public void verify() throws Error {
      try (var transport = open()) {
        if (!transport.isConnected())
          throw new Error("connection-failed", "SMTP connection failed.", null);
      } catch (MessagingException e) {
        throw failure(e, "connection-failed", 0);
      }
    }

    public void disconnect() {
      disconnected = true;
    }

    @Override
    public void close() {
      disconnect();
    }

    private static String checked(String header) throws Error {
      if (header == null || header.indexOf('\r') >= 0 || header.indexOf('\n') >= 0)
        throw new Error("send-failed", "Invalid SMTP header", null);
      return header;
    }

    private static void recipients(
        MimeMessage message, jakarta.mail.Message.RecipientType type, List<String> items)
        throws MessagingException, Error {
      if (items != null)
        for (var item : items)
          message.addRecipients(type, InternetAddress.parse(checked(item), true));
    }

    private static void body(MimePart part, Message input) throws MessagingException {
      if (input.text() != null && input.html() != null) {
        var alt = new MimeMultipart("alternative");
        var text = new MimeBodyPart();
        text.setText(input.text(), "UTF-8", "plain");
        alt.addBodyPart(text);
        var html = new MimeBodyPart();
        html.setText(input.html(), "UTF-8", "html");
        alt.addBodyPart(html);
        part.setContent(alt);
      } else if (input.html() != null) part.setText(input.html(), "UTF-8", "html");
      else part.setText(Objects.toString(input.text(), ""), "UTF-8", "plain");
    }

    static MimeMessage compose(Session session, Message input)
        throws MessagingException, IOException {
      var m = new MimeMessage(session);
      m.setFrom(new InternetAddress(checked(input.from()), true));
      recipients(m, jakarta.mail.Message.RecipientType.TO, input.to());
      recipients(m, jakarta.mail.Message.RecipientType.CC, input.cc());
      recipients(m, jakarta.mail.Message.RecipientType.BCC, input.bcc());
      if (input.replyTo() != null)
        m.setReplyTo(InternetAddress.parse(checked(input.replyTo()), true));
      m.setSubject(checked(input.subject()), "UTF-8");
      if (input.headers() != null)
        for (var h : input.headers().entrySet()) {
          if (!h.getKey().matches("[!-9;-~]+"))
            throw new Error("send-failed", "Invalid SMTP header", null);
          for (var value : h.getValue()) m.addHeader(h.getKey(), checked(value));
        }
      if (input.attachments() == null || input.attachments().isEmpty()) body(m, input);
      else {
        var multi = new MimeMultipart("mixed");
        var first = new MimeBodyPart();
        body(first, input);
        multi.addBodyPart(first);
        for (var a : input.attachments()) {
          var part = new MimeBodyPart();
          if (a.content() != null)
            part.setDataHandler(
                new DataHandler(
                    new ByteArrayDataSource(
                        a.content(),
                        checked(
                            Objects.requireNonNullElse(
                                a.contentType(), "application/octet-stream")))));
          else if (a.path() != null) part.attachFile(a.path().toFile());
          else throw new Error("send-failed", "Missing attachment content", null);
          part.setFileName(checked(a.filename()));
          if (a.cid() != null && !a.cid().isEmpty()) {
            part.setContentID("<" + checked(a.cid()) + ">");
            part.setDisposition(Part.INLINE);
          } else part.setDisposition(Part.ATTACHMENT);
          multi.addBodyPart(part);
        }
        m.setContent(multi);
      }
      m.saveChanges();
      return m;
    }

    private static List<String> addresses(Address[] items) {
      if (items == null) return List.of();
      return Arrays.stream(items)
          .map(a -> a instanceof InternetAddress i ? i.getAddress() : a.toString())
          .toList();
    }

    public Result sendMail(Message message) throws Error {
      try (var t = open()) {
        try {
          var m = compose(session, message);
          var recipients = m.getAllRecipients();
          try {
            t.sendMessage(m, recipients);
            return new Result(
                m.getMessageID(),
                addresses(recipients),
                List.of(),
                sanitize(t.getLastServerResponse()).strip());
          } catch (SendFailedException e) {
            var accepted = addresses(e.getValidSentAddresses());
            if (accepted.isEmpty()) throw e;
            var rejected = new ArrayList<>(addresses(e.getInvalidAddresses()));
            rejected.addAll(addresses(e.getValidUnsentAddresses()));
            return new Result(
                m.getMessageID(),
                accepted,
                List.copyOf(rejected),
                sanitize(t.getLastServerResponse()).strip());
          }
        } catch (Error e) {
          throw e;
        } catch (MessagingException | IOException e) {
          throw failure(e, "send-failed", t.getLastReturnCode());
        }
      } catch (MessagingException e) {
        throw failure(e, "disconnected", 0);
      }
    }
  }
}
