package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.MessagingChannel.*;
import java.io.*;
import java.time.*;
import java.util.*;

public final class TelegramChannel extends ChannelTransport {
  private final String parseMode;

  public TelegramChannel(
      BondRegistry registry, Clock clock, String botToken, String webhookSecret) {
    this(registry, clock, botToken, webhookSecret, "HTML");
  }

  public TelegramChannel(
      BondRegistry registry, Clock clock, String botToken, String webhookSecret, String parseMode) {
    super(registry, clock, "Telegram", botToken, webhookSecret);
    this.parseMode = parseMode;
  }

  @Override
  public boolean verifyWebhookSignature(Map<String, String> headers, byte[] body) {
    return has(secret) && equal(secret, header(headers, "x-telegram-bot-api-secret-token"));
  }

  @Override
  public Features listSupportedFeatures() {
    return new Features(true, true, true, true, false);
  }

  @Override
  public Result sendMessage(String to, Message message) throws IOException {
    if (!has(token)) throw new IOException("Telegram bot token is not configured.");
    var body = JSON.createObjectNode().put("chat_id", to);
    if (has(message.threadId())) {
      String id = message.threadId();
      try {
        var value = new java.math.BigDecimal(id.strip()).stripTrailingZeros();
        if (!Double.isFinite(value.doubleValue())) body.put("message_thread_id", id);
        else if (value.scale() <= 0
            && value.abs().compareTo(java.math.BigDecimal.valueOf(Integer.MAX_VALUE)) <= 0)
          body.put("message_thread_id", value.intValue());
        else if (value.scale() <= 0
            && value.abs().compareTo(java.math.BigDecimal.valueOf(Long.MAX_VALUE)) <= 0)
          body.put("message_thread_id", value.longValue());
        else body.put("message_thread_id", value.doubleValue());
      } catch (NumberFormatException e) {
        body.put("message_thread_id", id);
      }
    }
    if (has(message.text())) body.put("parse_mode", parseMode);
    String method = "sendMessage";
    if ("media".equals(message.kind()) && some(message.attachments())) {
      var a = message.attachments().getFirst();
      boolean image =
          has(a.contentType()) && a.contentType().startsWith("image/")
              || has(a.filename()) && a.filename().matches("(?is).*\\.(png|jpe?g|gif|webp)");
      method = image ? "sendPhoto" : "sendDocument";
      if (has(a.url())) body.put(image ? "photo" : "document", a.url());
      String caption = message.text() == null ? a.caption() : message.text();
      if (caption != null) body.put("caption", caption);
    } else if (message.text() != null) body.put("text", message.text());
    if (some(message.buttons())) {
      var buttons = body.putObject("reply_markup").putArray("inline_keyboard").addArray();
      for (var b : message.buttons())
        buttons.addObject().put("text", b.label()).put("callback_data", b.value());
    }
    var response = post("https://api.telegram.org/bot" + token + "/" + method, null, body);
    var r = response.path("result");
    if (!response.path("ok").isBoolean() || !response.path("ok").asBoolean() || r.isMissingNode())
      throw new IOException("Telegram rejected " + method + ".");
    return new Result(
        r.path("message_id").asText("undefined"),
        r.path("date").asDouble() != 0 ? seconds(r.get("date").asText()) : now());
  }

  private static String sender(JsonNode user) {
    var id = user.path("id");
    if (!id.isNumber()
        || Math.abs(id.asDouble()) > 9007199254740991L
        || id.asDouble() != id.asLong())
      throw new IllegalArgumentException("Telegram inbound payload has no valid sender id.");
    return Long.toString(id.asLong());
  }

  private static String thread(JsonNode msg) {
    var id = msg.path("message_thread_id");
    return id.isNumber() ? id.asText() : null;
  }

  private static String str(JsonNode n) {
    return has(n.textValue()) ? n.textValue() : null;
  }

  @Override
  public Inbound parseInbound(Object payload) {
    JsonNode p = JSON.valueToTree(payload);
    if (!p.isObject())
      throw new IllegalArgumentException("Telegram inbound payload is not an object.");
    for (String key : List.of("message", "edited_message", "channel_post", "edited_channel_post")) {
      var m = p.path(key);
      if (!p.hasNonNull(key)) continue;
      if (!m.isObject()) break;
      var files = new ArrayList<Attachment>();
      var caption = m.path("caption").textValue();
      var photo = m.path("photo");
      if (photo.isArray() && !photo.isEmpty()) {
        var last = photo.get(photo.size() - 1);
        if (last.path("file_id").isTextual())
          files.add(
              new Attachment(
                  last.path("file_unique_id").asText(last.get("file_id").asText()),
                  "image/jpeg",
                  null,
                  null,
                  str(m.path("caption"))));
      }
      var doc = m.path("document");
      if (doc.isObject())
        files.add(
            new Attachment(
                str(doc.path("file_name")),
                str(doc.path("mime_type")),
                null,
                null,
                str(m.path("caption"))));
      var time = m.path("date");
      return new Inbound(
          sender(m.hasNonNull("from") ? m.get("from") : m.path("chat")),
          name(),
          m.path("text").isTextual() ? m.get("text").textValue() : caption,
          files.isEmpty() ? null : files,
          payload,
          thread(m),
          time.isNumber() && time.asDouble() != 0 ? seconds(time.asText()) : now());
    }
    var cb = p.path("callback_query");
    if (cb.isObject())
      return new Inbound(
          sender(cb.path("from")),
          name(),
          cb.path("data").textValue(),
          null,
          payload,
          thread(cb.path("message")),
          now());
    var iq = p.path("inline_query");
    if (iq.path("query").isTextual())
      return new Inbound(
          sender(iq.path("from")), name(), iq.get("query").textValue(), null, payload, null, now());
    throw new IllegalArgumentException(
        "Telegram inbound payload did not match a supported update variant.");
  }
}
