package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.databind.*;
import dev.molecule.EmailsInbound.*;
import java.io.*;
import java.net.URLDecoder;
import java.security.*;
import java.time.*;
import java.util.*;
import java.util.regex.*;
import javax.crypto.*;
import javax.crypto.spec.SecretKeySpec;

public final class MailgunInbound implements ReplyProvider {
  private static final ObjectMapper JSON =
      new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
  private static final Pattern INTEGER = Pattern.compile("^\\s*([+-]?[0-9]+)");
  private final Clock clock;
  private final String key;
  private final long window;
  private final BondRegistry registry;

  public MailgunInbound(BondRegistry registry, Clock clock, String key, long window) {
    this.registry = registry;
    this.clock = clock;
    this.key = key;
    this.window = window > 0 ? window : 300;
  }

  static Map<String, String> form(Object body) {
    var fields = new LinkedHashMap<String, String>();
    if (body instanceof Map<?, ?> m)
      m.forEach(
          (k, v) -> {
            if (v != null) fields.put(k.toString(), v.toString());
          });
    else {
      String raw = body instanceof byte[] bytes ? new String(bytes, UTF_8) : body.toString();
      for (String pair : raw.replaceFirst("^\\?", "").split("&")) {
        if (pair.isEmpty()) continue;
        var parts = pair.split("=", 2);
        fields.putIfAbsent(decode(parts[0]), parts.length == 1 ? "" : decode(parts[1]));
      }
    }
    return fields;
  }

  private static String decode(String s) {
    return URLDecoder.decode(s.replaceAll("%(?![a-fA-F0-9]{2})", "%25"), UTF_8);
  }

  private static Long integer(String s) {
    if (s == null) return null;
    var match = INTEGER.matcher(s);
    if (!match.find()) return null;
    try {
      return Long.parseLong(match.group(1));
    } catch (NumberFormatException outOfRange) {
      return null;
    }
  }

  @Override
  public Boolean verifySignature(Map<String, Object> headers, Object body) {
    if (key == null || key.isEmpty())
      throw new IllegalStateException("Missing Mailgun webhook signing key");
    var f = form(body);
    String ts = f.get("timestamp"), token = f.get("token"), signature = f.get("signature");
    Long time = integer(ts);
    if (time == null
        || token == null
        || token.isEmpty()
        || signature == null
        || !signature.matches("[0-9a-fA-F]{64}")
        || Math.abs((double) clock.instant().getEpochSecond() - time) > window) return false;
    try {
      var hmac = Mac.getInstance("HmacSHA256");
      hmac.init(new SecretKeySpec(key.getBytes(UTF_8), "HmacSHA256"));
      return MessageDigest.isEqual(
          hmac.doFinal((ts + token).getBytes(UTF_8)), HexFormat.of().parseHex(signature));
    } catch (GeneralSecurityException ex) {
      throw new IllegalStateException(ex);
    }
  }

  static List<String> splitAddressList(String input) {
    var list = new ArrayList<String>();
    if (input == null) return list;
    int start = 0, depth = 0;
    boolean quoted = false;
    for (int i = 0; i < input.length(); i++) {
      char c = input.charAt(i);
      if (c == '"' && (i == 0 || input.charAt(i - 1) != '\\')) quoted = !quoted;
      if (quoted) continue;
      if (c == '<') depth++;
      else if (c == '>') depth = Math.max(0, depth - 1);
      else if (c == ',' && depth == 0) {
        var part = input.substring(start, i).strip();
        if (!part.isEmpty()) list.add(part);
        start = i + 1;
      }
    }
    var tail = input.substring(start).strip();
    if (!tail.isEmpty()) list.add(tail);
    return list;
  }

  private static JsonNode parse(String input) {
    if (input != null)
      try {
        return JSON.readTree(input);
      } catch (IOException malformed) {
        /* Invalid optional fields are ignored. */
      }
    return JSON.missingNode();
  }

  private static String unwrap(String value) {
    return value == null || value.isBlank() ? null : value.strip().replaceAll("^<|>$", "");
  }

  private static Map<String, Object> headers(String input) {
    var raw = parse(input);
    var out = new LinkedHashMap<String, Object>();
    if (raw.isArray())
      for (var pair : raw) {
        if (!pair.isArray() || !pair.path(0).isTextual() || !pair.path(1).isTextual()) continue;
        String key = pair.get(0).asText().toLowerCase(Locale.ROOT), value = pair.get(1).asText();
        out.merge(
            key,
            value,
            (a, b) -> {
              var items = new ArrayList<>();
              if (a instanceof List<?> list) items.addAll(list);
              else items.add(a);
              items.add(b);
              return items;
            });
      }
    return out;
  }

  static String fallback(String from, Object date, String subject) {
    if (date instanceof List<?> values) date = values.getFirst();
    try {
      var digest =
          MessageDigest.getInstance("SHA-256")
              .digest((from + "\0" + Objects.toString(date, "") + "\0" + subject).getBytes(UTF_8));
      return "mailgun-" + HexFormat.of().formatHex(digest, 0, 16);
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  private static String text(JsonNode raw, String field, String fallback) {
    return raw.path(field).isTextual() ? raw.get(field).textValue() : fallback;
  }

  private static List<InboundEmailAttachment> attachments(Map<String, String> fields) {
    var count = integer(fields.get("attachment-count"));
    if (count == null || count < 1) return null;
    var sorted = new TreeMap<Long, InboundEmailAttachment>();
    for (var entry : fields.entrySet()) {
      var key = entry.getKey();
      if (!key.matches("attachment-[1-9][0-9]*")) continue;
      var i = integer(key.substring(11));
      if (i == null || i > count) continue;
      var raw = parse(entry.getValue());
      if (!raw.isObject()) continue;
      sorted.put(
          i,
          new InboundEmailAttachment(
              text(raw, "name", key),
              text(raw, "content-type", "application/octet-stream"),
              text(raw, "content", ""),
              raw.path("size").isNumber() ? raw.get("size").asDouble() : null,
              text(raw, "content-id", null)));
    }
    return sorted.isEmpty() ? null : List.copyOf(sorted.values());
  }

  @Override
  public InboundEmail parseWebhookPayload(Map<String, Object> requestHeaders, Object body) {
    var f = form(body);
    var headers = headers(f.get("message-headers"));
    String message = unwrap(f.getOrDefault("Message-Id", f.get("message-id"))),
        reply = unwrap(f.getOrDefault("In-Reply-To", f.get("in-reply-to")));
    var references =
        Arrays.stream(
                f.getOrDefault("References", f.getOrDefault("references", "")).split("(?U)\\s+"))
            .filter(v -> !v.isBlank())
            .map(MailgunInbound::unwrap)
            .toList();
    var time = integer(f.get("timestamp"));
    var from = f.getOrDefault("From", f.getOrDefault("from", f.getOrDefault("sender", "")));
    var subject = f.getOrDefault("Subject", f.getOrDefault("subject", ""));
    var id = message == null ? fallback(from, headers.get("date"), subject) : message;
    var cc = splitAddressList(f.getOrDefault("Cc", f.get("cc")));
    var to = splitAddressList(f.getOrDefault("To", f.getOrDefault("to", f.get("recipient"))));
    return new InboundEmail(
        id,
        from,
        to,
        cc.isEmpty() ? null : cc,
        subject,
        f.get("body-plain"),
        f.get("body-html"),
        attachments(f),
        headers,
        time == null ? clock.instant() : Instant.ofEpochSecond(time),
        message == null || message.isEmpty() ? null : message,
        reply == null || reply.isEmpty() ? null : reply,
        references.isEmpty() ? null : references);
  }

  @Override
  public Boolean supportsReply() {
    return true;
  }

  @Override
  public InboundEmailReplyResult replyTo(InboundEmail email, InboundEmailReply reply) {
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
