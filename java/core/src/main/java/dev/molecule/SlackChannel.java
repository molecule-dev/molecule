package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.databind.*;
import dev.molecule.MessagingChannel.*;
import java.io.*;
import java.net.URLDecoder;
import java.time.*;
import java.util.*;

public final class SlackChannel extends ChannelTransport {
  private final long tolerance;

  public SlackChannel(BondRegistry registry, Clock clock, String botToken, String signingSecret) {
    this(registry, clock, botToken, signingSecret, 300);
  }

  public SlackChannel(
      BondRegistry registry,
      Clock clock,
      String botToken,
      String signingSecret,
      long toleranceSeconds) {
    super(registry, clock, "Slack", botToken, signingSecret);
    tolerance = toleranceSeconds;
  }

  @Override
  public boolean verifyWebhookSignature(Map<String, String> headers, byte[] body) {
    var signature = header(headers, "x-slack-signature");
    var ts = header(headers, "x-slack-request-timestamp");
    if (!has(secret) || !has(ts) || !has(signature) || !ts.matches("[0-9]{1,20}")) return false;
    if (Math.abs(clock.instant().getEpochSecond() - Double.parseDouble(ts)) > tolerance)
      return false;
    return equal(signature, "v0=" + mac("v0:" + ts + ":", body));
  }

  @Override
  public Result sendMessage(String to, Message message) throws IOException {
    if (!has(token))
      throw new IOException(
          "Slack channel provider requires a bot token. Set config.botToken or SLACK_BOT_TOKEN.");
    var body = JSON.createObjectNode().put("channel", to);
    if (message.text() != null) body.put("text", message.text());
    if (has(message.threadId())) body.put("thread_ts", message.threadId());
    if ("rich".equals(message.kind()) && some(message.buttons())) {
      var blocks = body.putArray("blocks");
      if (has(message.text()))
        blocks
            .addObject()
            .put("type", "section")
            .putObject("text")
            .put("type", "mrkdwn")
            .put("text", message.text());
      var elements = blocks.addObject().put("type", "actions").putArray("elements");
      for (var b : message.buttons()) {
        var element =
            elements
                .addObject()
                .put("type", "button")
                .put("value", b.value())
                .put("action_id", "mol_action_" + (elements.size() - 1));
        element.putObject("text").put("type", "plain_text").put("text", b.label());
      }
    }
    if (some(message.attachments()))
      for (var a : message.attachments()) {
        var file = body.withArray("attachments").addObject();
        if (has(a.filename())) file.put("title", a.filename());
        if (has(a.caption())) file.put("text", a.caption()).put("fallback", a.caption());
        if (has(a.url()))
          file.put(
              has(a.contentType()) && a.contentType().startsWith("image/")
                  ? "image_url"
                  : "title_link",
              a.url());
      }
    var response = post("https://slack.com/api/chat.postMessage", "Bearer " + token, body);
    if (!response.path("ok").asBoolean()) throw new IOException("Slack rejected chat.postMessage.");
    var stamp = response.path("ts").textValue();
    if (!has(stamp)) throw new IOException("Slack chat.postMessage response missing ts");
    return new Result(stamp, seconds(stamp));
  }

  @Override
  public Inbound parseInbound(Object payload) {
    JsonNode p = JSON.valueToTree(payload);
    boolean form = p.isTextual();
    if (form) {
      var obj = JSON.createObjectNode();
      for (var pair : p.asText().split("&")) {
        if (pair.isEmpty()) continue;
        var parts = pair.split("=", 2);
        obj.put(
            URLDecoder.decode(parts[0], UTF_8),
            parts.length == 2 ? URLDecoder.decode(parts[1], UTF_8) : "");
      }
      p = obj;
    }
    if (!p.isContainerNode())
      throw new IllegalArgumentException("Slack parseInbound: payload is not an object");
    if (form || p.path("command").isTextual() && p.path("user_id").isTextual()) {
      var text = (p.path("command").asText("/unknown") + " " + p.path("text").asText("")).strip();
      return new Inbound(
          p.path("user_id").asText("unknown"), name(), text, null, payload, null, now());
    }
    var event = p.path("event");
    if ("event_callback".equals(p.path("type").textValue()) && event.isContainerNode()) {
      var ts = event.path("ts").textValue();
      var thread = event.path("thread_ts").textValue();
      return new Inbound(
          event.path("user").isTextual() ? event.get("user").textValue() : "unknown",
          name(),
          event.path("text").textValue(),
          null,
          payload,
          has(thread) ? thread : null,
          has(ts) ? seconds(ts) : now());
    }
    throw new IllegalArgumentException("Slack parseInbound: unrecognised payload shape");
  }
}
