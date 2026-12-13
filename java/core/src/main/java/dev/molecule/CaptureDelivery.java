package dev.molecule;

import dev.molecule.Activity.*;
import dev.molecule.PushNotifications.*;
import dev.molecule.Webhook.*;
import java.io.IOException;
import java.time.*;
import java.time.temporal.ChronoUnit;
import java.util.*;

public final class CaptureDelivery {
  private final Activity activity;

  public CaptureDelivery(BondRegistry registry) {
    activity = new Activity(registry);
  }

  private static String uuid() {
    return UUID.randomUUID().toString();
  }

  private static Instant now() {
    return Instant.now().truncatedTo(ChronoUnit.MILLIS);
  }

  private void log(
      String id, Type type, Status status, String to, String summary, Object body, Object result) {
    activity.record(new Event(id, type, status, to, summary, body, result, now().toString()));
  }

  public Webhook.Provider webhook(Webhook.Provider delegate) {
    return new Webhook.Provider() {
      public WebhookRegistration register(String url, List<String> events, WebhookOptions options) {
        if (delegate != null) return delegate.register(url, events, options);
        return new WebhookRegistration(
            "captured-" + uuid(),
            url,
            events,
            options == null ? "" : Objects.requireNonNullElse(options.secret(), ""),
            true,
            now());
      }

      public void unregister(String id) {
        if (delegate != null) delegate.unregister(id);
      }

      public List<WebhookRegistration> list() {
        return delegate == null ? List.of() : delegate.list();
      }

      public List<WebhookDelivery> getDeliveryLog(String id, PaginationOptions opt) {
        return delegate == null ? List.of() : delegate.getDeliveryLog(id, opt);
      }

      private WebhookDeliveryResult ok(String id, String delivery) {
        return new WebhookDeliveryResult("captured-" + id, delivery, 200d, true, 0d);
      }

      public WebhookDeliveryResult retry(String id) {
        return delegate == null ? ok(uuid(), id) : delegate.retry(id);
      }

      public List<WebhookDeliveryResult> dispatch(String event, Object payload) {
        String id = uuid(), summary = "Webhook dispatch: " + event;
        var body = new LinkedHashMap<String, Object>();
        body.put("event", event);
        body.put("payload", payload);
        List<WebhookDeliveryResult> results;
        try {
          results =
              delegate == null
                  ? List.of(ok(id, "captured-" + uuid()))
                  : delegate.dispatch(event, payload);
        } catch (RuntimeException e) {
          log(
              id,
              Type.webhook,
              Status.failed,
              event,
              summary,
              body,
              Map.of("error", String.valueOf(e.getMessage())));
          throw e;
        }
        log(
            id,
            Type.webhook,
            delegate == null ? Status.captured : Status.sent,
            event,
            summary,
            body,
            results);
        return results;
      }
    };
  }

  public PushNotifications.Provider push(PushNotifications.Provider delegate, String publicKey) {
    return new PushNotifications.Provider() {
      public void configure(VapidConfig config) {
        if (delegate != null) delegate.configure(config);
      }

      public Result send(Subscription subscription, Payload payload, Options options)
          throws IOException {
        var id = uuid();
        var body = new LinkedHashMap<String, Object>();
        body.put("subscription", subscription);
        body.put("payload", payload);
        if (options != null) body.put("options", options);
        Result result;
        try {
          result =
              delegate == null
                  ? new Result(201, Map.of(), "")
                  : delegate.send(subscription, payload, options);
        } catch (IOException | RuntimeException e) {
          log(
              id,
              Type.push,
              Status.failed,
              subscription.endpoint(),
              payload.title(),
              body,
              Map.of("error", String.valueOf(e.getMessage())));
          throw e;
        }
        log(
            id,
            Type.push,
            delegate == null ? Status.captured : Status.sent,
            subscription.endpoint(),
            payload.title(),
            body,
            result);
        return result;
      }

      public List<Outcome<Subscription>> sendMany(
          List<Subscription> subscriptions, Payload payload, Options options) {
        var results = new ArrayList<Outcome<Subscription>>();
        for (var sub : subscriptions) {
          try {
            results.add(new Outcome<>(sub, send(sub, payload, options), null));
          } catch (IOException | RuntimeException e) {
            results.add(new Outcome<>(sub, null, e));
          }
        }
        return results;
      }

      public VapidKeys generateVapidKeys() {
        if (delegate != null) return delegate.generateVapidKeys();
        throw new IllegalStateException(
            "api-push-capture (intercept-only mode) cannot generate VAPID keys — there is no real push transport behind it. Wrap a real provider instead (createPushCaptureProvider(realProvider)), or generate keys once with web-push's generateVapidKeys() and set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY.");
      }

      public Optional<String> getPublicKey() {
        return (delegate == null ? Optional.<String>empty() : delegate.getPublicKey())
            .or(() -> Optional.ofNullable(publicKey));
      }

      public Optional<String> fetchPublicKey() throws IOException {
        return delegate == null ? getPublicKey() : delegate.fetchPublicKey();
      }
    };
  }

  public MessagingChannel.Provider channel(MessagingChannel.Provider delegate) {
    return new MessagingChannel.Provider() {
      public String name() {
        return delegate == null ? "capture" : delegate.name();
      }

      public MessagingChannel.Result sendMessage(String to, MessagingChannel.Message message)
          throws IOException {
        var id = uuid();
        var body = Map.of("to", to, "message", message);
        MessagingChannel.Result result;
        try {
          result =
              delegate == null
                  ? new MessagingChannel.Result("captured-" + id, now().toString())
                  : delegate.sendMessage(to, message);
        } catch (IOException | RuntimeException e) {
          log(
              id,
              Type.channel,
              Status.failed,
              to,
              message.text(),
              body,
              Map.of("error", String.valueOf(e.getMessage())));
          throw e;
        }
        log(
            id,
            Type.channel,
            delegate == null ? Status.captured : Status.sent,
            to,
            message.text(),
            body,
            result);
        return result;
      }

      public boolean verifyWebhookSignature(Map<String, String> headers, byte[] body) {
        return delegate != null && delegate.verifyWebhookSignature(headers, body);
      }

      public MessagingChannel.Inbound parseInbound(Object payload) {
        return delegate == null
            ? new MessagingChannel.Inbound("", name(), null, null, payload, null, now().toString())
            : delegate.parseInbound(payload);
      }

      public MessagingChannel.Features listSupportedFeatures() {
        return delegate == null
            ? new MessagingChannel.Features(true, true, true, true, false)
            : delegate.listSupportedFeatures();
      }
    };
  }
}
