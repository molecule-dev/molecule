package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.MessagingChannel.*;
import java.io.*;
import java.time.*;
import java.util.*;

public final class MessengerChannel extends MetaChannel {
  public MessengerChannel(
      BondRegistry registry, Clock clock, String pageAccessToken, String appSecret) {
    super(registry, clock, "Messenger", pageAccessToken, appSecret);
  }

  @Override
  public Result sendMessage(String to, Message message) throws IOException {
    if (!has(to)) throw new IOException("Messenger recipient (PSID) is required.");
    if (!has(token)) throw new IOException("Messenger page access token is not configured.");
    var body = JSON.createObjectNode().put("messaging_type", "RESPONSE");
    body.putObject("recipient").put("id", to);
    var part = body.putObject("message");
    if ("media".equals(message.kind()) && some(message.attachments())) {
      var a = message.attachments().getFirst();
      var media = part.putObject("attachment").put("type", type(a, false)).putObject("payload");
      if (has(a.url())) media.put("url", a.url()).put("is_reusable", false);
    } else if ("rich".equals(message.kind())
        && some(message.buttons())
        && message.buttons().size() <= 3) {
      var buttons =
          part.putObject("attachment")
              .put("type", "template")
              .putObject("payload")
              .put("template_type", "button")
              .put("text", Objects.toString(message.text(), ""))
              .putArray("buttons");
      for (var b : message.buttons())
        buttons
            .addObject()
            .put("type", "postback")
            .put("title", b.label())
            .put("payload", b.value());
    } else {
      if (message.text() != null) part.put("text", message.text());
      if ("rich".equals(message.kind()) && some(message.buttons()))
        for (var b : message.buttons())
          part.withArray("quick_replies")
              .addObject()
              .put("content_type", "text")
              .put("title", b.label())
              .put("payload", b.value());
    }
    var response =
        post(
            API
                + "me/messages?access_token="
                + java.net.URLEncoder.encode(token, java.nio.charset.StandardCharsets.UTF_8)
                    .replace("+", "%20"),
            null,
            body);
    if (response.hasNonNull("error")) throw new IOException("Messenger rejected the message.");
    return new Result(response.path("message_id").asText(""), now());
  }

  @Override
  public Inbound parseInbound(Object payload) {
    JsonNode p = JSON.valueToTree(payload);
    if (!p.isObject())
      throw new IllegalArgumentException("Messenger inbound payload is not an object.");
    var e = p.at("/entry/0/messaging/0");
    if (!e.isObject())
      throw new IllegalArgumentException("Messenger inbound payload has no messaging entries.");
    var files = new ArrayList<Attachment>();
    String text = null;
    if (e.hasNonNull("message")) {
      var m = e.get("message");
      text = m.at("/quick_reply/payload").asText(m.path("text").textValue());
      for (var item : m.path("attachments")) {
        var kind = item.path("type").asText("");
        var mime =
            switch (kind) {
              case "image", "video", "audio" -> kind + "/*";
              case "file" -> "application/octet-stream";
              default -> null;
            };
        files.add(new Attachment(null, mime, str(item.at("/payload/url")), null, null));
      }
    } else if (e.hasNonNull("postback"))
      text = e.at("/postback/payload").asText(e.at("/postback/title").textValue());
    else if (!e.hasNonNull("delivery") && !e.hasNonNull("read"))
      throw new IllegalArgumentException(
          "Messenger inbound payload did not match a supported messaging variant.");
    var stamp = e.path("timestamp").asLong();
    return new Inbound(
        e.at("/sender/id").asText(""),
        name(),
        text,
        files.isEmpty() ? null : files,
        payload,
        null,
        stamp == 0 ? now() : JsonOutput.iso(Instant.ofEpochMilli(stamp)));
  }
}
