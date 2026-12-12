package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-webhook. */
public final class Webhook extends RequiredBond<Webhook.Provider> {
  public record WebhookOptions(String secret, Map<String, String> headers, Double retryCount) {}

  public record WebhookRegistration(
      String id,
      String url,
      List<String> events,
      String secret,
      Boolean active,
      java.time.Instant createdAt) {}

  public record WebhookDeliveryResult(
      String webhookId, String deliveryId, Double status, Boolean success, Double duration) {}

  public record WebhookDelivery(
      String id,
      String webhookId,
      String event,
      Object payload,
      Double status,
      Boolean success,
      Double duration,
      java.time.Instant createdAt,
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          String deliveryKey) {
    public WebhookDelivery(
        String id,
        String webhookId,
        String event,
        Object payload,
        Double status,
        Boolean success,
        Double duration,
        java.time.Instant createdAt) {
      this(id, webhookId, event, payload, status, success, duration, createdAt, null);
    }
  }

  public record PaginationOptions(Double limit, Double offset) {}

  public interface Provider {
    WebhookRegistration register(String url, List<String> events, WebhookOptions options);

    void unregister(String webhookId);

    List<WebhookDeliveryResult> dispatch(String event, Object payload);

    List<WebhookRegistration> list();

    List<WebhookDelivery> getDeliveryLog(String webhookId, PaginationOptions options);

    WebhookDeliveryResult retry(String deliveryId);
  }

  public Webhook(BondRegistry registry) {
    super(
        registry,
        "webhook",
        Provider.class,
        "Webhook provider not configured. Bond one first using bond('webhook', provider).",
        true);
  }

  public WebhookRegistration register(String url, List<String> events, WebhookOptions options) {
    return getProvider().register(url, events, options);
  }

  public void unregister(String webhookId) {
    getProvider().unregister(webhookId);
  }

  public List<WebhookDeliveryResult> dispatch(String event, Object payload) {
    return getProvider().dispatch(event, payload);
  }

  public List<WebhookRegistration> list() {
    return getProvider().list();
  }

  public List<WebhookDelivery> getDeliveryLog(String webhookId, PaginationOptions options) {
    return getProvider().getDeliveryLog(webhookId, options);
  }

  public WebhookDeliveryResult retry(String deliveryId) {
    return getProvider().retry(deliveryId);
  }
}
