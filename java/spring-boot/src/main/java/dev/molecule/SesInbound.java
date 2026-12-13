package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.databind.*;
import dev.molecule.EmailsInbound.*;
import jakarta.mail.*;
import jakarta.mail.internet.*;
import java.io.*;
import java.net.URI;
import java.security.*;
import java.security.cert.*;
import java.time.*;
import java.util.*;

/** Authenticate the original SNS envelope before parsing mail or acknowledging a subscription. */
public final class SesInbound implements ReplyProvider {
  private static final ObjectMapper JSON =
      new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
  private final BondRegistry registry;
  private final String topic, account;
  private final Map<String, X509Certificate> certificates = new LinkedHashMap<>();

  public SesInbound(BondRegistry registry, String topic, String account) {
    this.registry = registry;
    this.topic = topic == null ? "" : topic.strip();
    this.account = account == null ? "" : account.strip();
  }

  private static boolean confirmation(JsonNode n) {
    return Set.of("SubscriptionConfirmation", "UnsubscribeConfirmation")
        .contains(n.path("Type").asText());
  }

  static String canonical(JsonNode n) {
    var fields =
        confirmation(n)
            ? List.of(
                "Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type")
            : List.of("Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type");
    var out = new StringBuilder();
    for (String key : fields)
      if (n.has(key)) out.append(key).append('\n').append(n.get(key).asText()).append('\n');
    return out.toString();
  }

  private static boolean allowed(String url) {
    try {
      var u = URI.create(url);
      return "https".equalsIgnoreCase(u.getScheme())
          && u.getHost() != null
          && u.getHost()
              .toLowerCase(Locale.ROOT)
              .matches("sns\\.[a-z]{2}(?:-gov)?-[a-z]+-\\d\\.amazonaws\\.com(?:\\.cn)?")
          && u.getRawUserInfo() == null
          && (u.getPort() == -1 || u.getPort() == 443)
          && u.getPath().toLowerCase(Locale.ROOT).endsWith(".pem");
    } catch (IllegalArgumentException ex) {
      return false;
    }
  }

  private X509Certificate certificate(String url)
      throws GeneralSecurityException, IOException, InterruptedException {
    synchronized (certificates) {
      var cert = certificates.get(url);
      if (cert != null && cert.getNotAfter().toInstant().isAfter(Instant.now())) return cert;
    }
    var response =
        new Http(registry)
            .get(
                url,
                Map.of(
                    "redirect",
                    "manual",
                    "responseType",
                    "text",
                    "timeout",
                    5000,
                    "maxResponseBytes",
                    65536));
    if (response.status() != 200
        || !(response.data() instanceof String pem)
        || !pem.contains("BEGIN CERTIFICATE"))
      throw new CertificateException("Invalid SNS signing certificate");
    var cert =
        (X509Certificate)
            CertificateFactory.getInstance("X.509")
                .generateCertificate(new ByteArrayInputStream(pem.getBytes(UTF_8)));
    cert.checkValidity();
    synchronized (certificates) {
      if (certificates.size() >= 64) certificates.remove(certificates.keySet().iterator().next());
      certificates.put(url, cert);
    }
    return cert;
  }

  private static JsonNode parse(Object body) {
    try {
      return body instanceof String s
          ? JSON.readValue(s, JsonNode.class)
          : body instanceof byte[] b ? JSON.readValue(b, JsonNode.class) : JSON.valueToTree(body);
    } catch (IOException ex) {
      throw new IllegalArgumentException("SES inbound webhook body is not valid JSON.", ex);
    }
  }

  private static boolean valid(JsonNode n) {
    for (String k :
        List.of(
            "Type",
            "MessageId",
            "Message",
            "Timestamp",
            "Signature",
            "SigningCertURL",
            "SignatureVersion")) if (!n.path(k).isTextual()) return false;
    return true;
  }

  @Override
  public Boolean verifySignature(Map<String, Object> headers, Object body) {
    JsonNode n;
    try {
      n = parse(body);
    } catch (IllegalArgumentException ex) {
      return false;
    }
    if (!valid(n)) return false;
    if (topic.isEmpty() && account.isEmpty())
      throw new IllegalStateException(
          "Neither AWS_SES_INBOUND_TOPIC_ARN nor AWS_SES_INBOUND_ACCOUNT_ID is set — SES inbound webhook verification is fail-closed without an origin pin. Set AWS_SES_INBOUND_TOPIC_ARN to the exact topic ARN your SES receipt rule publishes to, or AWS_SES_INBOUND_ACCOUNT_ID to your 12-digit AWS account id, in api/.env.");
    String arn = n.path("TopicArn").asText("");
    String[] parts = arn.split(":", -1);
    boolean matches =
        !topic.isEmpty() && topic.equals(arn)
            || parts.length >= 6 && account.matches("[0-9]{12}") && parts[4].equals(account);
    String url = n.get("SigningCertURL").asText();
    if (!matches || !allowed(url)) return false;
    var algorithm =
        switch (n.get("SignatureVersion").asText()) {
          case "2" -> "SHA256withRSA";
          case "1" -> "SHA1withRSA";
          default -> null;
        };
    if (algorithm == null) return false;
    try {
      var verifier = Signature.getInstance(algorithm);
      verifier.initVerify(certificate(url).getPublicKey());
      verifier.update(canonical(n).getBytes(UTF_8));
      return verifier.verify(Base64.getDecoder().decode(n.get("Signature").asText()));
    } catch (GeneralSecurityException | IOException | IllegalArgumentException ex) {
      return false;
    } catch (InterruptedException stopped) {
      Thread.currentThread().interrupt();
      return false;
    }
  }

  private static String unwrap(String value) {
    return value == null || value.isBlank() ? null : value.strip().replaceAll("^<|>$", "");
  }

  private static List<String> refs(String value) {
    if (value == null || value.isBlank()) return null;
    return Arrays.stream(value.strip().split("\\s+")).map(SesInbound::unwrap).toList();
  }

  private static List<String> strings(JsonNode values) {
    return values.isArray() ? Arrays.asList(JSON.convertValue(values, String[].class)) : List.of();
  }

  private static void header(Map<String, Object> headers, String key, String value) {
    headers.merge(
        key.toLowerCase(Locale.ROOT),
        value,
        (a, b) -> {
          var list = new ArrayList<Object>();
          if (a instanceof List<?> values) list.addAll(values);
          else list.add(a);
          list.add(b);
          return list;
        });
  }

  @Override
  public InboundEmail parseWebhookPayload(Map<String, Object> ignored, Object body) {
    var n = parse(body);
    if (!valid(n))
      throw new IllegalArgumentException(
          "SES inbound webhook body is not an SNS notification payload.");
    var headers = new LinkedHashMap<String, Object>();
    if (confirmation(n)) {
      if (n.path("SubscribeURL").isTextual())
        headers.put("x-sns-subscribe-url", n.get("SubscribeURL").asText());
      return new InboundEmail(
          n.get("MessageId").asText(),
          "",
          List.of(),
          null,
          "__sns:" + n.get("Type").asText(),
          null,
          null,
          null,
          headers,
          Instant.parse(n.get("Timestamp").asText()),
          null,
          null,
          null);
    }
    JsonNode ses;
    try {
      ses = JSON.readValue(n.get("Message").asText(), JsonNode.class);
    } catch (IOException ex) {
      throw new IllegalArgumentException(
          "SES inbound notification `Message` is not valid JSON.", ex);
    }
    var mail = ses.path("mail");
    if (!mail.isObject())
      throw new IllegalArgumentException("SES inbound notification is missing the `mail` field.");
    var time = Instant.parse(mail.required("timestamp").asText());
    String id = mail.required("messageId").asText();
    var content = ses.path("content").textValue();
    if (content != null && !content.isEmpty())
      return mime(Base64.getMimeDecoder().decode(content), id, time);
    var common = mail.path("commonHeaders");
    for (var h : mail.path("headers"))
      if (h.path("name").isTextual() && h.path("value").isTextual())
        header(headers, h.get("name").asText(), h.get("value").asText());
    Map.of(
            "subject",
            "subject",
            "messageId",
            "message-id",
            "inReplyTo",
            "in-reply-to",
            "references",
            "references")
        .forEach(
            (key, name) -> {
              if (common.path(key).isTextual()) headers.putIfAbsent(name, common.get(key).asText());
            });
    var from = strings(common.path("from"));
    var to = strings(common.path("to"));
    var cc = strings(common.path("cc"));
    return new InboundEmail(
        id,
        from.isEmpty() ? mail.path("source").asText("") : from.getFirst(),
        to.isEmpty() ? strings(mail.path("destination")) : to,
        cc.isEmpty() ? null : cc,
        common.path("subject").asText(""),
        null,
        null,
        null,
        headers,
        time,
        Objects.requireNonNullElse(unwrap(common.path("messageId").textValue()), id),
        unwrap(common.path("inReplyTo").textValue()),
        refs(common.path("references").textValue()));
  }

  private static List<String> addresses(Address[] values) {
    return values == null
        ? List.of()
        : Arrays.stream(values)
            .map(a -> a instanceof InternetAddress i ? i.getAddress() : a.toString())
            .toList();
  }

  private static final class Parts {
    String text, html;
    final List<InboundEmailAttachment> files = new ArrayList<>();

    void read(Part p, int depth) throws IOException, MessagingException {
      if (depth > 32) throw new MessagingException("Excessive MIME nesting");
      if (p.isMimeType("multipart/*")) {
        var multi = (Multipart) p.getContent();
        for (int i = 0; i < multi.getCount(); i++) read(multi.getBodyPart(i), depth + 1);
      } else if (p.getFileName() == null
          && !Part.ATTACHMENT.equalsIgnoreCase(p.getDisposition())
          && p.isMimeType("text/plain")) text = (String) p.getContent();
      else if (p.getFileName() == null
          && !Part.ATTACHMENT.equalsIgnoreCase(p.getDisposition())
          && p.isMimeType("text/html")) html = (String) p.getContent();
      else {
        byte[] bytes;
        try (var input = p.getInputStream()) {
          bytes = input.readAllBytes();
        }
        var cid = p.getHeader("Content-ID");
        files.add(
            new InboundEmailAttachment(
                Objects.requireNonNullElse(p.getFileName(), "attachment"),
                new ContentType(p.getContentType()).getBaseType(),
                Base64.getEncoder().encodeToString(bytes),
                (double) bytes.length,
                cid == null ? null : unwrap(cid[0])));
      }
    }
  }

  private static InboundEmail mime(byte[] raw, String id, Instant time) {
    try {
      var m = new MimeMessage(Session.getInstance(new Properties()), new ByteArrayInputStream(raw));
      var parts = new Parts();
      parts.read(m, 0);
      var headers = new LinkedHashMap<String, Object>();
      var all = m.getAllHeaders();
      while (all.hasMoreElements()) {
        var h = all.nextElement();
        String key = h.getName().toLowerCase(Locale.ROOT);
        if (!Set.of("content-type", "content-disposition", "date").contains(key))
          header(headers, key, MimeUtility.decodeText(MimeUtility.unfold(h.getValue())));
      }
      String references = m.getHeader("References", " ");
      if (references != null && !references.isBlank() && references.strip().matches(".*\\s+.*"))
        headers.put("references", List.of(references.strip().split("\\s+")));
      var cc = addresses(m.getRecipients(Message.RecipientType.CC));
      return new InboundEmail(
          id,
          Objects.requireNonNullElse(m.getHeader("From", ", "), ""),
          addresses(m.getRecipients(Message.RecipientType.TO)),
          cc.isEmpty() ? null : cc,
          Objects.requireNonNullElse(m.getSubject(), ""),
          parts.text,
          parts.html,
          parts.files.isEmpty() ? null : parts.files,
          headers,
          time,
          Objects.requireNonNullElse(unwrap(m.getMessageID()), id),
          unwrap(m.getHeader("In-Reply-To", null)),
          refs(references));
    } catch (IOException | MessagingException ex) {
      throw new IllegalArgumentException("Invalid SES MIME content", ex);
    }
  }

  @Override
  public Boolean supportsReply() {
    return true;
  }

  @Override
  public InboundEmailReplyResult replyTo(InboundEmail email, InboundEmailReply reply) {
    return InboundReplies.send(registry, email, reply);
  }
}
