package dev.molecule;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.molecule.MessagingChannel.*;
import java.io.*;
import java.time.*;
import java.util.*;

public final class WhatsAppChannel extends MetaChannel {
  private final String phoneNumberId;

  public WhatsAppChannel(
      BondRegistry registry,
      Clock clock,
      String accessToken,
      String phoneNumberId,
      String appSecret) {
    super(registry, clock, "WhatsApp", accessToken, appSecret);
    this.phoneNumberId = phoneNumberId;
  }

  public record Template(String name, String language, List<String> bodyParameters) {}

  public record Extensions(Template template) {}

  private ObjectNode build(String to, Message message) {
    var body =
        JSON.createObjectNode()
            .put("messaging_product", "whatsapp")
            .put("recipient_type", "individual")
            .put("to", to);
    if (message.payload() != null) {
      JsonNode payload = JSON.valueToTree(message.payload());
      if (payload.hasNonNull("template")) {
        var ref = JSON.convertValue(payload.get("template"), Template.class);
        var template = body.put("type", "template").putObject("template").put("name", ref.name());
        template.putObject("language").put("code", ref.language());
        if (some(ref.bodyParameters())) {
          var params =
              template
                  .putArray("components")
                  .addObject()
                  .put("type", "body")
                  .putArray("parameters");
          for (var v : ref.bodyParameters()) params.addObject().put("type", "text").put("text", v);
        }
        return body;
      }
    }
    if ("rich".equals(message.kind()) && some(message.buttons())) {
      var interactive =
          body.put("type", "interactive").putObject("interactive").put("type", "button");
      if (has(message.text())) interactive.putObject("body").put("text", message.text());
      var buttons = interactive.putObject("action").putArray("buttons");
      for (var b : message.buttons().stream().limit(3).toList())
        buttons
            .addObject()
            .put("type", "reply")
            .putObject("reply")
            .put("id", b.value())
            .put("title", b.label());
      return body;
    }
    if ("media".equals(message.kind()) && some(message.attachments())) {
      var a = message.attachments().getFirst();
      if (has(a.url())) {
        var kind = type(a, true);
        var media = body.put("type", kind).putObject(kind).put("link", a.url());
        var caption = a.caption() == null ? message.text() : a.caption();
        if (caption != null && !Set.of("audio", "sticker").contains(kind))
          media.put("caption", caption);
        if (kind.equals("document") && has(a.filename())) media.put("filename", a.filename());
        return body;
      }
    }
    body.put("type", "text").putObject("text").put("body", Objects.toString(message.text(), ""));
    return body;
  }

  @Override
  public Result sendMessage(String to, Message message) throws IOException {
    if (!has(token)) throw new IOException("WhatsApp access token is not configured.");
    if (!has(phoneNumberId)) throw new IOException("WhatsApp phone-number id is not configured.");
    var response = post(API + phoneNumberId + "/messages", "Bearer " + token, build(to, message));
    var id = response.at("/messages/0/id").textValue();
    if (!has(id))
      throw new IOException("WhatsApp Cloud API response did not include a message id.");
    return new Result(id, now());
  }

  @Override
  public Inbound parseInbound(Object payload) {
    JsonNode p = JSON.valueToTree(payload);
    if (!p.isObject())
      throw new IllegalArgumentException("WhatsApp inbound payload is not an object.");
    var e = p.at("/entry/0/changes/0/value");
    if (!e.isObject())
      throw new IllegalArgumentException(
          "WhatsApp inbound payload did not match a supported webhook variant.");
    var m = e.at("/messages/0");
    if (!m.isObject())
      return new Inbound(
          e.at("/metadata/display_phone_number").asText(""),
          name(),
          null,
          null,
          payload,
          null,
          now());
    var type = m.path("type").asText("");
    var inner = m.path(type);
    String text = null;
    List<Attachment> files = null;
    switch (type) {
      case "text" -> text = inner.path("body").textValue();
      case "button" -> text = inner.path("payload").asText(inner.path("text").textValue());
      case "interactive" ->
          text =
              inner
                  .at("/button_reply/id")
                  .asText(
                      inner
                          .at("/list_reply/id")
                          .asText(
                              inner
                                  .at("/button_reply/title")
                                  .asText(inner.at("/list_reply/title").textValue())));
      case "location" -> {
        if (inner.isObject()) {
          text =
              inner.path("latitude").asText("undefined")
                  + ","
                  + inner.path("longitude").asText("undefined");
          for (String field : List.of("name", "address"))
            if (has(inner.path(field).textValue())) text += " " + inner.path(field).textValue();
        }
      }
      case "image", "audio", "video", "document", "sticker" -> {
        if (inner.isObject()) {
          text = inner.path("caption").textValue();
          files =
              List.of(
                  new Attachment(
                      str(inner.path("filename")),
                      str(inner.path("mime_type")),
                      null,
                      null,
                      str(inner.path("caption"))));
        }
      }
      default -> {
        /* Unknown message types carry only their envelope. */
      }
    }
    var stamp = m.path("timestamp").asText("");
    return new Inbound(
        m.path("from").textValue(),
        name(),
        text,
        files,
        payload,
        null,
        has(stamp) ? seconds(stamp) : now());
  }
}
