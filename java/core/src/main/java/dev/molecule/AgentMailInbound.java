package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.molecule.EmailsInbound.*;
import java.io.*;
import java.net.*;
import java.security.*;
import java.time.*;
import java.util.*;
import javax.crypto.*;
import javax.crypto.spec.SecretKeySpec;
import okhttp3.*;

/** Verify the raw request before parsing. Parsing may retrieve message bodies and attachments. */
public final class AgentMailInbound implements ReplyProvider {
  private static final ObjectMapper JSON =
      new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
  private final Http api;
  private final Clock clock;
  private final String base, key, secret, inbox;
  private final long window;
  private final LinkedHashMap<String, String> boxes = new LinkedHashMap<>();

  interface Download {
    byte[] get(String url) throws IOException;
  }

  private final Download download;

  public AgentMailInbound(
      Http client, Clock clock, String key, String secret, String base, String inbox, long window) {
    this(client, clock, key, secret, base, inbox, window, AgentMailInbound::download);
  }

  AgentMailInbound(
      Http client,
      Clock clock,
      String key,
      String secret,
      String base,
      String inbox,
      long window,
      Download download) {
    this.api = client;
    this.clock = clock;
    this.key = key;
    this.secret = secret;
    this.base =
        base == null || base.isBlank()
            ? "https://api.agentmail.to"
            : base.strip().replaceFirst("/+$", "");
    this.inbox = inbox == null || inbox.isBlank() ? null : inbox.strip();
    this.window = window > 0 ? window : 300;
    this.download = download;
  }

  private static byte[] download(String address) throws IOException {
    var url = PageFetch.validateUrl(address, false);
    if (!url.isHttps()) throw new IOException("AgentMail downloads require HTTPS.");
    var ip =
        Uptime.resolvePublicAddress(url.host())
            .orElseThrow(() -> new UnknownHostException("No public address"));
    var pinned = List.of(InetAddress.getByName(ip.address()));
    var client =
        new OkHttpClient.Builder()
            .proxy(Proxy.NO_PROXY)
            .dns(host -> pinned)
            .retryOnConnectionFailure(false)
            .followRedirects(false)
            .followSslRedirects(false)
            .callTimeout(Duration.ofSeconds(60))
            .build();
    try (var response = client.newCall(new Request.Builder().url(url).build()).execute()) {
      if (!response.isSuccessful())
        throw new IOException(
            "AgentMail attachment download failed with HTTP " + response.code() + ".");
      int limit = 32 * 1024 * 1024;
      var bytes = response.body().byteStream().readNBytes(limit + 1);
      if (bytes.length > limit) throw new IOException("AgentMail attachment exceeds 32 MiB.");
      return bytes;
    }
  }

  private static String header(Map<String, Object> headers, String field) {
    for (String prefix : List.of("svix-", "webhook-"))
      for (var e : headers.entrySet())
        if (e.getKey().equalsIgnoreCase(prefix + field) && e.getValue() != null)
          return e.getValue() instanceof List<?> values
              ? String.join(", ", values.stream().map(Object::toString).toList())
              : e.getValue().toString();
    return null;
  }

  private static byte[] decode(String s) {
    try {
      return Base64.getDecoder().decode(s.replace('-', '+').replace('_', '/'));
    } catch (IllegalArgumentException ex) {
      return new byte[0];
    }
  }

  @Override
  public Boolean verifySignature(Map<String, Object> headers, Object body) {
    if (secret == null || secret.isBlank())
      throw new IllegalStateException("AGENTMAIL_WEBHOOK_SECRET is not set.");
    var id = header(headers, "id");
    var timestamp = header(headers, "timestamp");
    var signatures = header(headers, "signature");
    if (id == null
        || id.isEmpty()
        || timestamp == null
        || !timestamp.matches("[0-9]+")
        || signatures == null
        || !(body instanceof String || body instanceof byte[])) return false;
    var bytes = decode(secret.strip().replaceFirst("^whsec_", ""));
    if (bytes.length == 0) return false;
    try {
      long seconds = Long.parseLong(timestamp), now = clock.instant().getEpochSecond();
      if (seconds > now + window || seconds < now - window) return false;
      var mac = Mac.getInstance("HmacSHA256");
      mac.init(new SecretKeySpec(bytes, "HmacSHA256"));
      mac.update((id + "." + timestamp + ".").getBytes(UTF_8));
      var expected =
          mac.doFinal(body instanceof byte[] raw ? raw : body.toString().getBytes(UTF_8));
      for (var s : signatures.split("\\s+"))
        if (s.startsWith("v1,") && MessageDigest.isEqual(expected, decode(s.substring(3))))
          return true;
      return false;
    } catch (NumberFormatException e) {
      return false;
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException(e);
    }
  }

  private static String segment(String v) {
    if (v.equals(".") || v.equals("..")) throw new IllegalArgumentException("Invalid path segment");
    return MarketHttp.encode(v)
        .replace("+", "%20")
        .replace("%21", "!")
        .replace("%27", "'")
        .replace("%28", "(")
        .replace("%29", ")")
        .replace("%7E", "~");
  }

  private static String path(String box, String id) {
    return "/v0/inboxes/" + segment(box) + "/messages/" + segment(id);
  }

  private JsonNode request(String path, Object body) {
    if (key == null || key.isBlank())
      throw new IllegalStateException("AGENTMAIL_API_KEY is not set.");
    var headers =
        new LinkedHashMap<>(Map.of("Authorization", "Bearer " + key, "Accept", "application/json"));
    if (body != null) headers.put("Content-Type", "application/json");
    Map<String, Object> opts = Map.of("headers", headers, "timeout", 15000, "redirect", "manual");
    try {
      var result = body == null ? api.get(base + path, opts) : api.post(base + path, body, opts);
      return JSON.valueToTree(result.data());
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    }
  }

  private static List<String> strings(JsonNode value, boolean trim) {
    var out = new ArrayList<String>();
    for (var x : value.isArray() ? value : List.of(value))
      if (x.isTextual() && (!trim || !x.asText().isBlank()))
        out.add(trim ? x.asText().strip() : x.asText());
    return out;
  }

  private static Map<String, Object> headers(JsonNode h) {
    var values = new LinkedHashMap<String, List<String>>();
    for (var e : h.properties())
      values
          .computeIfAbsent(e.getKey().toLowerCase(Locale.ROOT), ignored -> new ArrayList<>())
          .addAll(strings(e.getValue(), false));
    var out = new LinkedHashMap<String, Object>();
    values.forEach(
        (k, v) -> {
          if (!v.isEmpty()) out.put(k, v.size() == 1 ? v.getFirst() : v);
        });
    return out;
  }

  private static String unwrap(String value) {
    if (value == null) return null;
    String clean = value.strip().replaceAll("^<|>$", "");
    return clean.isEmpty() ? null : clean;
  }

  private static String text(JsonNode node, String key, String alt) {
    var s = node.path(key).textValue();
    return s == null || s.isEmpty() ? alt : s;
  }

  private Instant received(JsonNode msg) {
    for (var field : List.of("timestamp", "created_at"))
      try {
        return Instant.parse(msg.path(field).asText());
      } catch (DateTimeException e) {
        continue;
      }
    return clock.instant();
  }

  @Override
  public InboundEmail parseWebhookPayload(Map<String, Object> ignored, Object body) {
    JsonNode parsed;
    try {
      parsed =
          body instanceof String s
              ? JSON.readValue(s, JsonNode.class)
              : body instanceof byte[] bytes
                  ? JSON.readValue(bytes, JsonNode.class)
                  : JSON.valueToTree(body);
    } catch (IOException e) {
      throw new IllegalArgumentException("AgentMail webhook body is not valid JSON.", e);
    }
    if (!parsed.isObject())
      throw new IllegalArgumentException("AgentMail webhook payload is not a JSON object.");
    var event = text(parsed, "event_type", null);
    if (event == null)
      throw new IllegalArgumentException("AgentMail webhook payload has no `event_type`.");
    if (!event.startsWith("message.received"))
      throw new IllegalArgumentException(
          "AgentMail event \""
              + event
              + "\" is not an inbound message — register this webhook URL for `message.received` (and, if wanted, its .spam/.blocked/.unauthenticated variants) only.");
    var message = parsed.path("message");
    var box = text(message, "inbox_id", null);
    var id = text(message, "message_id", null);
    if (box == null || id == null)
      throw new IllegalArgumentException(
          "AgentMail webhook payload has no `message` with string `inbox_id` and `message_id`.");
    if (inbox != null && !inbox.equals(box))
      throw new IllegalArgumentException(
          "AgentMail webhook is for inbox \""
              + box
              + "\", not the configured AGENTMAIL_INBOX_ID — scope the webhook to this inbox (inbox_ids on the webhook) or unset AGENTMAIL_INBOX_ID.");
    ObjectNode m = ((ObjectNode) message).deepCopy();
    if (!m.path("text").isTextual() && !m.path("html").isTextual())
      m.setAll((ObjectNode) request(path(box, id), null));
    var from = strings(m.path(m.hasNonNull("from") ? "from" : "from_"), true);
    var cc = strings(m.path("cc"), true);
    var refs =
        strings(m.path("references"), true).stream()
            .map(AgentMailInbound::unwrap)
            .filter(Objects::nonNull)
            .toList();
    var attachments = new ArrayList<InboundEmailAttachment>();
    if (m.path("attachments").isArray())
      for (var a : m.path("attachments")) {
        var file = text(a, "attachment_id", null);
        if (file == null) continue;
        var url =
            text(
                request(path(box, id) + "/attachments/" + segment(file), null),
                "download_url",
                null);
        if (url == null)
          throw new IllegalStateException(
              "AgentMail returned no download_url for attachment "
                  + file
                  + " of message "
                  + id
                  + ".");
        try {
          attachments.add(
              new InboundEmailAttachment(
                  text(a, "filename", file),
                  text(a, "content_type", "application/octet-stream"),
                  Base64.getEncoder().encodeToString(download.get(url)),
                  a.path("size").isNumber() ? a.get("size").doubleValue() : null,
                  text(a, "content_id", null)));
        } catch (IOException e) {
          throw new UncheckedIOException(e);
        }
      }
    synchronized (boxes) {
      if (boxes.size() >= 1000) boxes.pollFirstEntry();
      boxes.put(id, box);
    }
    return new InboundEmail(
        id,
        from.isEmpty() ? "" : from.getFirst(),
        strings(m.path("to"), true),
        cc.isEmpty() ? null : cc,
        text(m, "subject", ""),
        m.path("text").textValue(),
        m.path("html").textValue(),
        attachments.isEmpty() ? null : attachments,
        headers(m.path("headers")),
        received(m),
        unwrap(id),
        unwrap(m.path("in_reply_to").textValue()),
        refs.isEmpty() ? null : refs);
  }

  @Override
  public Boolean supportsReply() {
    return true;
  }

  @Override
  public InboundEmailReplyResult replyTo(InboundEmail email, InboundEmailReply reply) {
    String box;
    synchronized (boxes) {
      box = inbox != null ? inbox : boxes.get(email.id());
    }
    if (box == null)
      throw new IllegalStateException(
          "Cannot reply to AgentMail message "
              + email.id()
              + ": its inbox is unknown in this process. Set AGENTMAIL_INBOX_ID to the inbox_id that receives mail (required for replies sent from a later request or after a restart).");
    var body = JSON.createObjectNode();
    if (!email.from().isEmpty()) body.put("to", email.from());
    if (reply.textBody() != null) body.put("text", reply.textBody());
    if (reply.htmlBody() != null) body.put("html", reply.htmlBody());
    if (reply.headers() != null && !reply.headers().isEmpty())
      body.set("headers", JSON.valueToTree(reply.headers()));
    if (reply.attachments() != null)
      for (var a : reply.attachments()) {
        var file =
            body.withArray("attachments")
                .addObject()
                .put("filename", a.name())
                .put("content_type", a.contentType())
                .put("content", a.contentBase64());
        if (a.contentId() != null)
          file.put("content_id", a.contentId()).put("content_disposition", "inline");
      }
    return new InboundEmailReplyResult(
        request(path(box, email.id()) + "/reply", body).required("message_id").asText());
  }
}
