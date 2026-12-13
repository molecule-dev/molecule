package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.databind.*;
import dev.molecule.MessagingChannel.*;
import java.io.*;
import java.security.*;
import java.time.*;
import java.util.*;

public final class DiscordChannel extends ChannelTransport {
  public DiscordChannel(BondRegistry registry, Clock clock, String botToken, String publicKey) {
    super(registry, clock, "Discord", botToken, publicKey);
  }

  @Override
  public boolean verifyWebhookSignature(Map<String, String> headers, byte[] body) {
    var signature = header(headers, "x-signature-ed25519");
    var ts = header(headers, "x-signature-timestamp");
    if (!has(secret)
        || !has(ts)
        || !has(signature)
        || secret.length() != 64
        || signature.strip().length() != 128) return false;
    try {
      var key =
          KeyFactory.getInstance("Ed25519")
              .generatePublic(
                  new java.security.spec.X509EncodedKeySpec(
                      HexFormat.of().parseHex("302a300506032b6570032100" + secret)));
      var verifier = Signature.getInstance("Ed25519");
      verifier.initVerify(key);
      verifier.update(ts.getBytes(UTF_8));
      verifier.update(body);
      return verifier.verify(HexFormat.of().parseHex(signature.strip()));
    } catch (GeneralSecurityException | IllegalArgumentException invalid) {
      return false;
    }
  }

  @Override
  public Result sendMessage(String to, Message message) throws IOException {
    if (!has(to)) throw new IOException("Discord channel ID is required.");
    if (!has(token))
      throw new IOException(
          "Discord bot token not configured. Set CHANNEL_DISCORD_BOT_TOKEN or provide a REST client.");
    var body = JSON.createObjectNode();
    if (has(message.text())) body.put("content", message.text());
    if (some(message.buttons())) {
      var components =
          body.putArray("components").addObject().put("type", 1).putArray("components");
      for (var b : message.buttons())
        components
            .addObject()
            .put("type", 2)
            .put("style", 1)
            .put("label", b.label())
            .put("custom_id", b.value());
    }
    if (some(message.attachments()))
      for (var a : message.attachments())
        if (has(a.url())) {
          var embed = body.withArray("embeds").addObject().put("url", a.url());
          if (has(a.caption())) embed.put("description", a.caption());
          if (has(a.contentType()) && a.contentType().startsWith("image/"))
            embed.putObject("image").put("url", a.url());
        }
    if (has(message.threadId())) body.put("thread_id", message.threadId());
    var id =
        java.net.URLEncoder.encode(to, UTF_8)
            .replace("+", "%20")
            .replace("%7E", "~")
            .replace("%21", "!")
            .replace("%27", "'")
            .replace("%28", "(")
            .replace("%29", ")");
    var response =
        post("https://discord.com/api/v10/channels/" + id + "/messages", "Bot " + token, body);
    var stamp = response.path("timestamp").asText("");
    return new Result(
        response.path("id").asText(""), has(stamp) ? JsonOutput.iso(Instant.parse(stamp)) : now());
  }

  @Override
  public Inbound parseInbound(Object payload) {
    JsonNode p = JSON.valueToTree(payload);
    if (!p.isContainerNode())
      throw new IllegalArgumentException("Discord inbound payload must be an object.");
    var channel = p.at("/channel/id").asText(p.path("channel_id").asText(""));
    var from =
        p.at("/member/user/id").asText(p.at("/user/id").asText(p.at("/author/id").asText("")));
    var files = new ArrayList<Attachment>();
    for (var a : p.at("/message/attachments"))
      files.add(
          new Attachment(
              a.path("filename").textValue(),
              a.path("content_type").textValue(),
              a.path("url").textValue(),
              null,
              null));
    var command = p.at("/data/name").textValue();
    String text =
        switch (p.path("type").isNumber() ? p.path("type").asInt() : 0) {
          case 2 -> has(command) ? "/" + command : null;
          case 3 -> p.at("/data/custom_id").textValue();
          default -> p.path("content").textValue();
        };
    return new Inbound(
        from,
        name(),
        text,
        files.isEmpty() ? null : files,
        payload,
        has(channel) ? channel : null,
        now());
  }
}
