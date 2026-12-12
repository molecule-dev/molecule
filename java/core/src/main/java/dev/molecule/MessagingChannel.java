package dev.molecule;

import com.fasterxml.jackson.annotation.*;
import java.util.*;

public final class MessagingChannel {
  private MessagingChannel() {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Attachment(
      String filename, String contentType, String url, byte[] data, String caption) {}

  public record Button(String label, String value) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Message(
      String kind,
      String text,
      List<Attachment> attachments,
      List<Button> buttons,
      @JsonProperty("thread_id") String threadId,
      Object payload) {
    public Message(
        String kind,
        String text,
        List<Attachment> attachments,
        List<Button> buttons,
        String threadId) {
      this(kind, text, attachments, buttons, threadId, null);
    }
  }

  public record Result(String messageId, String deliveredAt) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Inbound(
      String from,
      String channel,
      String text,
      List<Attachment> attachments,
      Object payload,
      @JsonProperty("thread_id") String threadId,
      String receivedAt) {}

  public record Features(
      boolean text,
      boolean buttons,
      boolean attachments,
      boolean threads,
      boolean signedWebhooks) {}

  public interface Provider {
    String name();

    Result sendMessage(String to, Message message) throws java.io.IOException;

    boolean verifyWebhookSignature(Map<String, String> headers, byte[] body);

    Inbound parseInbound(Object payload);

    Features listSupportedFeatures();
  }

  public static NamedProviders<Provider> providers(BondRegistry registry) {
    return new NamedProviders<>(registry, NamedProviders.Category.CHANNEL, Provider.class);
  }
}
