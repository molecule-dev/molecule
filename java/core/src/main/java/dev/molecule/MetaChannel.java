package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.MessagingChannel.*;
import java.time.*;
import java.util.*;

abstract class MetaChannel extends ChannelTransport {
  static final String API = "https://graph.facebook.com/v22.0/";

  MetaChannel(BondRegistry registry, Clock clock, String name, String token, String secret) {
    super(registry, clock, name, token, secret);
  }

  @Override
  public Features listSupportedFeatures() {
    return new Features(true, true, true, false, true);
  }

  @Override
  public boolean verifyWebhookSignature(Map<String, String> headers, byte[] body) {
    var sig = header(headers, "x-hub-signature-256");
    if (!has(secret) || !has(sig) || !sig.strip().startsWith("sha256=")) return false;
    var value = sig.strip().substring(7).toLowerCase(Locale.ROOT);
    if ("whatsapp".equals(name())) value = value.strip();
    return equal(value, mac("", body));
  }

  static String str(JsonNode n) {
    return has(n.textValue()) ? n.textValue() : null;
  }

  static String type(Attachment a, boolean whatsapp) {
    String content = Objects.toString(a.contentType(), "");
    if (!whatsapp) content = content.toLowerCase(Locale.ROOT);
    if (whatsapp && content.equals("image/webp")) return "sticker";
    for (String t : List.of("image", "audio", "video")) if (content.startsWith(t + "/")) return t;
    String file = Objects.toString(a.filename(), "").toLowerCase(Locale.ROOT);
    if (file.endsWith(".webp")) return whatsapp ? "sticker" : "image";
    if (file.matches(".*\\.(png|jpe?g|gif)") || !whatsapp && file.endsWith(".bmp")) return "image";
    if (file.matches(whatsapp ? ".*\\.(mp4|3gp|mov)" : ".*\\.(mp4|mov|webm|avi|mkv)"))
      return "video";
    if (file.matches(whatsapp ? ".*\\.(mp3|ogg|amr|aac|m4a)" : ".*\\.(mp3|wav|ogg|m4a|aac|flac)"))
      return "audio";
    return whatsapp ? "document" : "file";
  }
}
