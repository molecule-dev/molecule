package dev.molecule;

public final class ActivityCapture {
  private ActivityCapture() {}

  public static void setup(
      BondRegistry registry,
      String url,
      String mode,
      String token,
      String appId,
      String publicKey) {
    if (url == null || url.isEmpty()) return;
    new Activity(registry).setSink(ActivitySinks.http(registry.getLogger(), url, token, appId));
    boolean tee = "tee".equals(mode);
    var capture = new Capture(registry);
    var delivery = new CaptureDelivery(registry);
    registry
        .get("email", Emails.Transport.class)
        .ifPresent(
            real -> {
              var wrapped = capture.email(tee ? real : null);
              registry.bond("email", wrapped);
              if (registry.get("emails", Emails.Transport.class).orElse(null) == real)
                registry.bond("emails", wrapped);
            });
    registry
        .get("sms", Sms.Provider.class)
        .ifPresent(real -> registry.bond("sms", capture.sms(tee ? real : null)));
    registry
        .get("webhook", Webhook.Provider.class)
        .ifPresent(real -> registry.bond("webhook", delivery.webhook(tee ? real : null)));
    registry
        .get("push-notifications", PushNotifications.Provider.class)
        .ifPresent(
            real ->
                registry.bond("push-notifications", delivery.push(tee ? real : null, publicKey)));
    registry
        .get("channel", MessagingChannel.Provider.class)
        .ifPresent(real -> registry.bond("channel", delivery.channel(tee ? real : null)));
  }
}
