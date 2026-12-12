package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Webhook.*;
import java.io.*;
import java.net.*;
import java.security.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import javax.crypto.*;
import javax.crypto.spec.SecretKeySpec;
import okhttp3.*;

/** In-memory webhook registrations and delivery history scoped to the application. */
public final class WebhookDeliveryService implements Webhook.Provider, AutoCloseable {
  public record Config(
      boolean queued,
      int retries,
      long delayMs,
      long maxDelayMs,
      int concurrency,
      long timeoutMs,
      String signatureHeader) {
    public Config {
      if (retries < 0
          || delayMs < 0
          || maxDelayMs < 0
          || concurrency < 1
          || timeoutMs <= 0
          || signatureHeader.isBlank())
        throw new IllegalArgumentException("Invalid webhook configuration");
    }

    public static Config http() {
      return new Config(false, 3, 1000, 1000, 1, 30000, "x-webhook-signature");
    }

    public static Config queue() {
      return new Config(true, 5, 1000, 60000, 10, 30000, "x-webhook-signature");
    }
  }

  interface Sender {
    int send(HttpUrl url, Map<String, String> headers, byte[] body, long timeout)
        throws IOException;
  }

  private record Target(
      WebhookRegistration registration, int retries, Map<String, String> headers) {}

  private final Config config;
  private final Sender sender;
  private final ExecutorService executor;
  private final Map<String, Target> targets = new LinkedHashMap<>();
  private final Map<String, WebhookDelivery> history = new LinkedHashMap<>();
  private final ObjectMapper json = new ObjectMapper();

  public WebhookDeliveryService(Config config) {
    this(config, WebhookDeliveryService::post);
  }

  WebhookDeliveryService(Config config, Sender sender) {
    this.config = config;
    this.sender = sender;
    executor =
        config.queued()
            ? Executors.newFixedThreadPool(config.concurrency(), Thread.ofVirtual().factory())
            : Executors.newVirtualThreadPerTaskExecutor();
  }

  private static int post(HttpUrl url, Map<String, String> headers, byte[] body, long timeout)
      throws IOException {
    var address =
        Uptime.resolvePublicAddress(url.host())
            .orElseThrow(() -> new UnknownHostException("No public address"));
    var pinned = List.of(InetAddress.getByName(address.address()));
    var client =
        new OkHttpClient.Builder()
            .proxy(Proxy.NO_PROXY)
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .dns(ignored -> pinned)
            .callTimeout(timeout, TimeUnit.MILLISECONDS)
            .build();
    var request = new Request.Builder().url(url).post(RequestBody.create(body, null));
    headers.forEach(request::header);
    try (var response = client.newCall(request.build()).execute()) {
      return response.code();
    }
  }

  private static String uuid() {
    return UUID.randomUUID().toString();
  }

  @Override
  public synchronized WebhookRegistration register(
      String url, List<String> events, WebhookOptions options) {
    var o = options == null ? new WebhookOptions(null, null, null) : options;
    var r =
        new WebhookRegistration(
            uuid(),
            url,
            List.copyOf(events),
            o.secret() == null ? uuid() : o.secret(),
            true,
            Instant.now());
    targets.put(
        r.id(),
        new Target(
            r,
            o.retryCount() == null ? config.retries() : o.retryCount().intValue(),
            o.headers() == null ? Map.of() : Map.copyOf(o.headers())));
    return r;
  }

  @Override
  public synchronized void unregister(String id) {
    if (targets.remove(id) == null)
      throw new IllegalArgumentException("Webhook \"" + id + "\" does not exist.");
  }

  @Override
  public synchronized List<WebhookRegistration> list() {
    return targets.values().stream().map(Target::registration).toList();
  }

  @Override
  public synchronized List<WebhookDelivery> getDeliveryLog(String id, PaginationOptions o) {
    var items =
        history.values().stream()
            .filter(d -> id.equals(d.webhookId()))
            .sorted(Comparator.comparing(WebhookDelivery::createdAt).reversed())
            .toList();
    long offset = o == null || o.offset() == null ? 0 : o.offset().intValue(),
        limit = o == null || o.limit() == null ? 50 : o.limit().intValue();
    int start = index(offset, items.size()), end = index(offset + limit, items.size());
    return items.subList(start, Math.max(start, end));
  }

  private static int index(long i, int n) {
    return (int) (i < 0 ? Math.max(0, i + n) : Math.min(n, i));
  }

  private synchronized Target lookup(String id) {
    return targets.get(id);
  }

  private synchronized void recordDelivery(WebhookDelivery d) {
    history.put(d.id(), d);
  }

  private static String sign(byte[] payload, String secret) {
    try {
      var mac = Mac.getInstance("HmacSHA256");
      mac.init(
          new SecretKeySpec(secret.isEmpty() ? new byte[1] : secret.getBytes(UTF_8), "HmacSHA256"));
      return HexFormat.of().formatHex(mac.doFinal(payload));
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException(e);
    }
  }

  private WebhookDeliveryResult deliver(
      Target target,
      String event,
      Object payload,
      String key,
      String jobId,
      Instant queuedAt,
      int retries) {
    var r = target.registration();
    byte[] body;
    try {
      body = json.writeValueAsString(payload).getBytes(UTF_8);
    } catch (IOException e) {
      throw new IllegalArgumentException("Invalid webhook payload", e);
    }
    var headers = new LinkedHashMap<String, String>();
    headers.put("content-type", "application/json");
    headers.put("x-webhook-event", event);
    if (key != null) headers.put("x-webhook-delivery-id", key);
    headers.put(config.signatureHeader(), sign(body, r.secret()));
    headers.putAll(target.headers());
    long delay = config.delayMs();
    for (int attempt = 0; ; attempt++) {
      String id = jobId == null ? uuid() : jobId;
      int status = 0;
      long start = System.nanoTime();
      try {
        if (jobId == null || lookup(r.id()) != null)
          status =
              sender.send(PageFetch.validateUrl(r.url(), false), headers, body, config.timeoutMs());
      } catch (IOException | IllegalArgumentException ex) {
        System.getLogger(getClass().getName())
            .log(
                System.Logger.Level.DEBUG,
                "Webhook delivery failed for " + id,
                ex.getClass().getSimpleName());
      }
      double duration = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
      boolean success = status >= 200 && status < 300;
      var d =
          new WebhookDelivery(
              id,
              r.id(),
              event,
              payload,
              (double) status,
              success,
              duration,
              queuedAt == null ? Instant.now() : queuedAt,
              key);
      boolean done = success || attempt >= retries;
      if (jobId == null || done) recordDelivery(d);
      if (done) return result(d);
      try {
        Thread.sleep(config.queued() ? Math.min(delay, config.maxDelayMs()) : delay);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        if (jobId != null) recordDelivery(d);
        return result(d);
      }
      if (config.queued())
        delay = delay > config.maxDelayMs() / 2 ? config.maxDelayMs() : delay * 2;
    }
  }

  private static WebhookDeliveryResult result(WebhookDelivery d) {
    return new WebhookDeliveryResult(d.webhookId(), d.id(), d.status(), d.success(), d.duration());
  }

  private WebhookDeliveryResult submit(Target target, String event, Object payload) {
    var id = uuid();
    var now = Instant.now();
    executor.execute(
        () ->
            deliver(
                target,
                event,
                payload,
                null,
                id,
                now,
                lookup(target.registration().id()) == null ? 0 : target.retries()));
    return new WebhookDeliveryResult(target.registration().id(), id, 202d, true, 0d);
  }

  @Override
  public List<WebhookDeliveryResult> dispatch(String event, Object payload) {
    List<Target> matching;
    synchronized (this) {
      matching =
          targets.values().stream().filter(t -> t.registration().events().contains(event)).toList();
    }
    if (config.queued()) return matching.stream().map(t -> submit(t, event, payload)).toList();
    var results =
        matching.stream()
            .map(
                t ->
                    CompletableFuture.supplyAsync(
                        () -> deliver(t, event, payload, uuid(), null, null, t.retries()),
                        executor))
            .toList();
    return results.stream().map(CompletableFuture::join).toList();
  }

  @Override
  public WebhookDeliveryResult retry(String id) {
    WebhookDelivery d;
    synchronized (this) {
      d = history.get(id);
    }
    if (d == null) throw new IllegalArgumentException("Delivery \"" + id + "\" does not exist.");
    var t = lookup(d.webhookId());
    if (t == null)
      throw new IllegalArgumentException("Webhook \"" + d.webhookId() + "\" no longer exists.");
    return config.queued()
        ? submit(t, d.event(), d.payload())
        : deliver(t, d.event(), d.payload(), d.deliveryKey(), null, null, 0);
  }

  @Override
  public void close() {
    executor.shutdownNow();
    executor.close();
  }
}
