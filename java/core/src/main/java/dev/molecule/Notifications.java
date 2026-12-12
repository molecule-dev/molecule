package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.time.*;
import java.time.format.DateTimeFormatterBuilder;
import java.util.*;
import java.util.concurrent.*;

public final class Notifications {
  public record Notification(String subject, String body, Map<String, ?> metadata) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Result(boolean success, String error, String channel, String sentAt) {
    public Result(boolean success, String error) {
      this(success, error, null, null);
    }
  }

  public interface Provider {
    String name();

    Result send(Notification notification) throws Exception;
  }

  private final BondRegistry registry;

  public Notifications(BondRegistry registry) {
    this.registry = registry;
  }

  public void setProvider(String name, Provider provider) {
    registry.bond("notifications", name, provider);
  }

  public Optional<Provider> getProvider(String name) {
    return registry.get("notifications", name, Provider.class);
  }

  public Map<String, Provider> getAllProviders() {
    return registry.getAll("notifications", Provider.class);
  }

  public boolean hasProvider() {
    return !getAllProviders().isEmpty();
  }

  static String timestamp(Instant now) {
    return new DateTimeFormatterBuilder().appendInstant(3).toFormatter().format(now);
  }

  public List<Result> notifyAll(Notification notification) {
    var providers = getAllProviders();
    var logger = registry.getLogger();
    if (providers.isEmpty()) {
      logger.warn("No notification providers configured. Notification not sent.");
      return List.of();
    }
    String sentAt = timestamp(Instant.now());
    try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
      var tasks = new LinkedHashMap<String, Future<Result>>();
      providers.forEach(
          (name, provider) -> tasks.put(name, executor.submit(() -> provider.send(notification))));
      var results = new ArrayList<Result>();
      for (var task : tasks.entrySet()) {
        String name = task.getKey();
        try {
          var result = task.getValue().get();
          if (!result.success())
            logger.warn(
                "Notification channel '"
                    + name
                    + "' failed: "
                    + Objects.requireNonNullElse(result.error(), "undefined"));
          results.add(new Result(result.success(), result.error(), name, sentAt));
        } catch (ExecutionException e) {
          String reason = Objects.toString(e.getCause().getMessage(), e.getCause().toString());
          logger.error("Notification channel '" + name + "' threw: " + reason);
          results.add(new Result(false, reason, name, sentAt));
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          throw new IllegalStateException(e);
        }
      }
      return List.copyOf(results);
    }
  }
}
