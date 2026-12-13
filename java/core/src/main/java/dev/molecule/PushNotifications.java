package dev.molecule;

import java.io.IOException;
import java.util.*;
import java.util.concurrent.*;

public final class PushNotifications {
  private static final String KEY = "push-notifications";

  public record Keys(String p256dh, String auth) {
    @Override
    public String toString() {
      return "Keys[redacted]";
    }
  }

  public record Subscription(String endpoint, Keys keys) {
    @Override
    public String toString() {
      return "Subscription[redacted]";
    }
  }

  public record Payload(String title, Map<String, Object> options) {}

  public record Options(Integer ttl, String urgency, String topic) {}

  public record Result(int statusCode, Map<String, String> headers, String body) {}

  public record Outcome<T>(T subscription, Result result, Exception error) {}

  public record VapidConfig(String email, String publicKey, String privateKey) {
    @Override
    public String toString() {
      return "VapidConfig[redacted]";
    }
  }

  public record VapidKeys(String publicKey, String privateKey) {
    @Override
    public String toString() {
      return "VapidKeys[redacted]";
    }
  }

  public record Target(String id, String pushPlatform, Object pushSubscription) {
    @Override
    public String toString() {
      return "Target[id=" + id + ",pushPlatform=" + pushPlatform + "]";
    }
  }

  public record DeviceResult(Target target, String platform, Result result, Exception error) {}

  public interface Provider {
    void configure(VapidConfig config);

    Result send(Subscription subscription, Payload payload, Options options) throws IOException;

    List<Outcome<Subscription>> sendMany(
        List<Subscription> subscriptions, Payload payload, Options options) throws IOException;

    VapidKeys generateVapidKeys();

    Optional<String> getPublicKey();

    default Optional<String> fetchPublicKey() throws IOException {
      return getPublicKey();
    }
  }

  public interface NativeProvider {
    String platform();

    Result send(String token, Payload payload, Options options) throws IOException;

    List<Outcome<String>> sendMany(List<String> tokens, Payload payload, Options options)
        throws IOException;
  }

  private final BondRegistry registry;

  public PushNotifications(BondRegistry registry) {
    this.registry = registry;
  }

  public void setProvider(Provider value) {
    registry.bond(KEY, value);
  }

  public Optional<Provider> getProvider() {
    return registry.get(KEY, Provider.class);
  }

  public boolean hasProvider() {
    return registry.isBonded(KEY);
  }

  public Provider requireProvider() {
    return getProvider()
        .orElseThrow(
            () ->
                new IllegalStateException(
                    "No push notification provider bonded. Call setProvider() with a PushNotificationProvider implementation (e.g. @molecule/api-push-notifications-web-push)."));
  }

  public void configure(VapidConfig config) {
    requireProvider().configure(config);
  }

  public Result send(Subscription subscription, Payload payload, Options options)
      throws IOException {
    return requireProvider().send(subscription, payload, options);
  }

  public List<Outcome<Subscription>> sendMany(
      List<Subscription> subscriptions, Payload payload, Options options) throws IOException {
    return requireProvider().sendMany(subscriptions, payload, options);
  }

  public VapidKeys generateVapidKeys() {
    return requireProvider().generateVapidKeys();
  }

  public Optional<String> getPublicKey() {
    return requireProvider().getPublicKey();
  }

  public Optional<String> fetchPublicKey() throws IOException {
    return requireProvider().fetchPublicKey();
  }

  public void setNativeProvider(String platform, NativeProvider value) {
    registry.bond(KEY, platform, value);
  }

  public Optional<NativeProvider> getNativeProvider(String platform) {
    return registry.get(KEY, platform, NativeProvider.class);
  }

  public boolean hasNativeProvider(String platform) {
    return registry.isBonded(KEY, platform);
  }

  public NativeProvider requireNativeProvider(String platform) {
    return getNativeProvider(platform)
        .orElseThrow(
            () ->
                new IllegalStateException(
                    "No native push notification provider bonded for platform '"
                        + platform
                        + "'. Call setNativeProvider('"
                        + platform
                        + "', provider) (e.g. @molecule/api-push-notifications-fcm)."));
  }

  private static Optional<String> token(Object value) {
    if (!(value instanceof String text)) return Optional.empty();
    return Optional.of(text.replaceAll("^[\\p{Z}\\t-\\r\\uFEFF]+|[\\p{Z}\\t-\\r\\uFEFF]+$", ""))
        .filter(t -> !t.isEmpty());
  }

  public static Optional<String> extractNativeToken(Object value) {
    if (value instanceof Map<?, ?> m)
      return token(m.get("registrationId")).or(() -> token(m.get("token")));
    return token(value);
  }

  private static Subscription web(Object value) {
    if (value instanceof Subscription s
        && s.endpoint != null
        && !s.endpoint.isEmpty()
        && s.keys != null
        && s.keys.p256dh != null
        && s.keys.auth != null) return s;
    if (value instanceof Map<?, ?> m
        && m.get("endpoint") instanceof String endpoint
        && !endpoint.isEmpty()
        && m.get("keys") instanceof Map<?, ?> keys
        && keys.get("p256dh") instanceof String p
        && keys.get("auth") instanceof String a) return new Subscription(endpoint, new Keys(p, a));
    return null;
  }

  public static String resolveDevicePlatform(Target target) {
    var platform = Objects.toString(target.pushPlatform, "").toLowerCase(Locale.ROOT);
    if (Set.of("web", "fcm", "apn").contains(platform)) return platform;
    if (web(target.pushSubscription) != null) return "web";
    if (target.pushSubscription instanceof Map<?, ?> m) {
      if (m.get("registrationType") instanceof String type && type.equalsIgnoreCase("FCM"))
        return "fcm";
      if (m.get("registrationId") instanceof String) return "apn";
    }
    return "web";
  }

  public Result sendToDevice(Target target, Payload payload, Options options) throws IOException {
    var platform = resolveDevicePlatform(target);
    if ("web".equals(platform)) {
      var subscription = web(target.pushSubscription);
      if (subscription == null)
        throw new IllegalArgumentException(
            "Invalid Web Push subscription: expected { endpoint, keys: { p256dh, auth } }.");
      return send(subscription, payload, options);
    }
    var token =
        extractNativeToken(target.pushSubscription)
            .orElseThrow(
                () ->
                    new IllegalArgumentException(
                        "Invalid "
                            + platform.toUpperCase(Locale.ROOT)
                            + " push subscription: expected a non-empty registrationId or token string."));
    return requireNativeProvider(platform).send(token, payload, options);
  }

  public List<DeviceResult> sendToDevices(List<Target> targets, Payload payload, Options options) {
    try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
      var tasks =
          targets.stream()
              .map(
                  target ->
                      CompletableFuture.supplyAsync(
                          () -> {
                            String platform = resolveDevicePlatform(target);
                            try {
                              return new DeviceResult(
                                  target, platform, sendToDevice(target, payload, options), null);
                            } catch (IOException | RuntimeException error) {
                              return new DeviceResult(target, platform, null, error);
                            }
                          },
                          executor))
              .toList();
      return tasks.stream().map(CompletableFuture::join).toList();
    }
  }
}
