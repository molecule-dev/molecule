package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.molecule.PushNotifications.*;
import java.util.*;
import java.util.concurrent.*;

public final class BrokerPush implements PushNotifications.Provider {
  private static final String NAME = "push-notifications";
  private static final ObjectMapper JSON =
      new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
  private final Broker broker;
  private volatile String key;

  public BrokerPush(Broker broker) {
    this.broker = broker;
  }

  public static final class PushServiceError extends RuntimeException {
    @java.io.Serial private static final long serialVersionUID = 1L;
    public final int statusCode;
    public final transient Map<String, String> headers;
    public final String body;

    PushServiceError(Result r) {
      super(
          "The push service answered "
              + r.statusCode()
              + ((r.statusCode() == 404 || r.statusCode() == 410)
                  ? ": the subscription is gone; delete it."
                  : "."));
      statusCode = r.statusCode();
      headers = r.headers() == null ? Map.of() : r.headers();
      body = r.body() == null ? "" : r.body();
    }
  }

  public void configure(VapidConfig config) {
    /* Hosted signing uses the service identity. */
  }

  private static boolean empty(String value) {
    return value == null || value.isEmpty();
  }

  public Result send(Subscription sub, Payload payload, Options options)
      throws java.io.IOException {
    int endpoint = Broker.limit(NAME, "maxEndpointChars"),
        keys = Broker.limit(NAME, "maxKeyChars"),
        max = Broker.limit(NAME, "maxPayloadChars");
    if (sub == null || empty(sub.endpoint()))
      throw Broker.invalid(
          "The subscription needs an \"endpoint\" URL string (from pushManager.subscribe()).");
    if (sub.endpoint().length() > endpoint)
      throw Broker.large(
          "The subscription endpoint is "
              + sub.endpoint().length()
              + " characters; the limit is "
              + endpoint
              + ".");
    if (sub.keys() == null || empty(sub.keys().p256dh()) || empty(sub.keys().auth()))
      throw Broker.invalid(
          "The subscription needs \"keys.p256dh\" and \"keys.auth\" (the base64url values pushManager.subscribe() returned).");
    if (sub.keys().auth().length() > keys || sub.keys().p256dh().length() > keys)
      throw Broker.large(
          "The subscription keys are too long; the limit is " + keys + " characters each.");
    if (payload == null || empty(payload.title()))
      throw Broker.invalid("The payload needs a non-empty \"title\" string.");
    int length = JSON.writeValueAsString(payload).length();
    if (length > max)
      throw Broker.large(
          "The payload is "
              + length
              + " characters serialized; the limit is "
              + max
              + " (the Web Push protocol caps the encrypted payload at 4096 bytes).");
    var body = new LinkedHashMap<String, Object>();
    body.put("subscription", sub);
    body.put("payload", payload);
    if (options != null) body.put("options", options);
    var result = JSON.convertValue(broker.post(NAME, "push/send", body, 15000), Result.class);
    if (result.statusCode() < 200 || result.statusCode() > 299) throw new PushServiceError(result);
    return result;
  }

  public List<Outcome<Subscription>> sendMany(
      List<Subscription> subscriptions, Payload payload, Options options) {
    if (subscriptions == null) return List.of();
    try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
      var tasks =
          subscriptions.stream()
              .map(
                  sub ->
                      CompletableFuture.supplyAsync(
                          () -> {
                            try {
                              return new Outcome<>(sub, send(sub, payload, options), null);
                            } catch (Exception e) {
                              return new Outcome<>(sub, null, e);
                            }
                          },
                          pool))
              .toList();
      return tasks.stream().map(CompletableFuture::join).toList();
    }
  }

  public Optional<String> getPublicKey() {
    return Optional.ofNullable(key);
  }

  public synchronized Optional<String> fetchPublicKey() {
    if (key == null)
      key = broker.post(NAME, "push/vapid-key", Map.of(), 15000).path("publicKey").textValue();
    return getPublicKey();
  }

  public VapidKeys generateVapidKeys() {
    throw Broker.invalid(
        "generateVapidKeys() is a self-hosted concern: the hosted service signs sends with molecule.dev's VAPID identity. Use @molecule/api-push-notifications-web-push to serve your own keys.");
  }
}
