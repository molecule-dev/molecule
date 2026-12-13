package dev.molecule;

import dev.molecule.Activity.*;
import java.io.IOException;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.*;

/** Capture-only when no delivery provider is supplied. */
public final class Capture {
  private final Activity activity;
  private final Analytics analytics;

  public Capture(BondRegistry registry) {
    activity = new Activity(registry);
    analytics = new Analytics(registry);
  }

  private void failure(String operation, String type) {
    analytics.trackBondFailure("emails-capture", operation, Map.of("name", type), null);
  }

  private void record(
      String id,
      Type type,
      Status status,
      String to,
      String summary,
      Object payload,
      Object result) {
    var event =
        new Event(
            id,
            type,
            status,
            to,
            summary,
            payload,
            result,
            Instant.now().truncatedTo(ChronoUnit.MILLIS).toString());
    if (type == Type.sms) {
      activity.record(event);
      return;
    }
    try {
      var sink = activity.getSink();
      if (sink.isPresent()) sink.get().record(event);
    } catch (Exception error) {
      if (error instanceof InterruptedException) Thread.currentThread().interrupt();
      failure("record", "ActivitySinkError");
    }
  }

  public Emails.Transport email(Emails.Transport real) {
    return message -> {
      String id = UUID.randomUUID().toString();
      var addresses = message.to().stream().map(Emails.Address::address).toList();
      var recipient = addresses.isEmpty() ? null : addresses.getFirst();
      Emails.Result result;
      try {
        result =
            real == null
                ? new Emails.Result(addresses, List.of(), "captured-" + id, null)
                : real.sendMail(message);
      } catch (IOException | RuntimeException error) {
        failure("send", "EmailDeliveryError");
        record(
            id,
            Type.email,
            Status.failed,
            recipient,
            message.subject(),
            message,
            Map.of("error", "Email delivery failed"));
        throw error;
      }
      record(
          id,
          Type.email,
          real == null ? Status.captured : Status.sent,
          recipient,
          message.subject(),
          message,
          result);
      return result;
    };
  }

  public Sms.Provider sms(Sms.Provider real) {
    return new Sms.Provider() {
      public Sms.Result send(String to, String text, Sms.Options options) throws IOException {
        var id = UUID.randomUUID().toString();
        var payload = new Sms.Message(to, text, options);
        Sms.Result result;
        try {
          result =
              real == null
                  ? new Sms.Result("captured-" + id, Sms.State.sent, to)
                  : real.send(to, text, options);
        } catch (IOException | RuntimeException error) {
          record(
              id,
              Type.sms,
              Status.failed,
              to,
              text,
              payload,
              Map.of("error", Objects.toString(error.getMessage(), "")));
          throw error;
        }
        record(
            id,
            Type.sms,
            real == null
                ? Status.captured
                : result.status() == Sms.State.failed ? Status.failed : Status.sent,
            to,
            text,
            payload,
            result);
        return result;
      }

      public Sms.Bulk sendBulk(List<Sms.Message> messages) {
        List<Sms.Result> results = new ArrayList<>();
        int failed = 0;
        for (var message : messages) {
          try {
            var result = send(message.to(), message.message(), message.options());
            if (result.status() == Sms.State.failed) failed++;
            results.add(result);
          } catch (IOException | RuntimeException failure) {
            results.add(new Sms.Result("", Sms.State.failed, message.to()));
            failed++;
          }
        }
        return new Sms.Bulk(results, messages.size(), messages.size() - failed, failed);
      }

      public Sms.Status getStatus(String id) throws IOException {
        return real == null ? new Sms.Status(id, Sms.State.sent, null, null) : real.getStatus(id);
      }
    };
  }
}
