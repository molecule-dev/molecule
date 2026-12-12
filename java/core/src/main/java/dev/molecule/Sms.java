package dev.molecule;

import java.io.IOException;
import java.time.Instant;
import java.util.List;

public final class Sms extends RequiredBond<Sms.Provider> {
  public enum State {
    queued,
    sent,
    delivered,
    failed
  }

  public record Options(String from, Instant scheduledAt, String callbackUrl) {}

  public record Message(String to, String message, Options options) {}

  public record Result(String id, State status, String to) {}

  public record Bulk(List<Result> results, int total, int successful, int failed) {}

  public record Status(String id, State status, Instant deliveredAt, String error) {}

  public interface Provider {
    Result send(String to, String message, Options options) throws IOException;

    Bulk sendBulk(List<Message> messages) throws IOException;

    Status getStatus(String id) throws IOException;
  }

  public Sms(BondRegistry registry) {
    super(
        registry,
        "sms",
        Provider.class,
        "SMS provider not configured. Bond one first using bond('sms', provider).",
        true);
  }

  public Result send(String to, String message, Options options) throws IOException {
    return getProvider().send(to, message, options);
  }

  public Bulk sendBulk(List<Message> messages) throws IOException {
    return getProvider().sendBulk(messages);
  }

  public Status getStatus(String id) throws IOException {
    return getProvider().getStatus(id);
  }
}
