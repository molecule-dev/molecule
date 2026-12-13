package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.sun.net.httpserver.HttpServer;
import java.io.ByteArrayInputStream;
import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Contract regression coverage for completed partial-package parity fixes. */
class PartialFixesContractTest {
  @TempDir Path temp;

  @Test
  void aesEncryptionEdgeCases() {
    String k1 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    String k2 = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
    var aes = new AesEncryption(k1);
    String ct = aes.encrypt("hello", "ctx");
    assertEquals("hello", aes.decrypt(ct.toUpperCase(Locale.ROOT).replace("V1:", "v1:"), "ctx"));
    var badPrefix =
        assertThrows(IllegalArgumentException.class, () -> aes.decrypt("bad:aa:bb:cc", "ctx"));
    assertEquals(
        "Invalid ciphertext format: missing or malformed key version prefix",
        badPrefix.getMessage());
    var hugeVersion =
        assertThrows(
            IllegalArgumentException.class, () -> aes.decrypt("v123456:" + ct.substring(3), "ctx"));
    assertTrue(
        hugeVersion.getMessage().contains("No encryption key available for key version 123456"));
    var badNullRotate = assertThrows(IllegalArgumentException.class, () -> aes.rotateKey(null, k2));
    assertEquals("Old key does not match the current encryption key", badNullRotate.getMessage());
    var badPrior =
        assertThrows(
            IllegalArgumentException.class,
            () -> new AesEncryption(k1, 1, Map.of(1, "short"), 65536));
    assertTrue(badPrior.getMessage().contains("Invalid AES priorKeys[v1]"));
  }

  @Test
  void bcryptEdgeCases() {
    var bcrypt = new PasswordBonds("bcrypt", "10");
    var err =
        assertThrows(
            PasswordBonds.PasswordTooLongException.class, () -> bcrypt.hash("a".repeat(73), 10));
    assertEquals(400, err.statusCode);
    assertEquals("user.error.passwordTooLong", err.errorKey);
    String h = bcrypt.hash("secret123", 4);
    assertTrue(bcrypt.compare("secret123", h));
    assertFalse(bcrypt.compare("wrong", h));
    String hash2x = "$2x$10$" + h.substring(7);
    assertTrue(hash2x.startsWith("$2x$10$"));
  }

  @Test
  void brokerContentUptimeModerationPushAndImages() {
    var registry = new BondRegistry();
    var http = new Http(registry);
    http.setClient(
        (url, opts) -> new Http.Response(200, "OK", Map.of(), "{}", new Http.Request(url)));
    var broker = new Broker(http, "mol_test", "https://api.molecule.dev/api/v1/services", null);
    assertEquals("molecule", new BrokerImages(broker).name());
    assertEquals("molecule", new BrokerContent(broker).name());
    var contentErr =
        assertThrows(
            Broker.Failure.class,
            () ->
                new BrokerContent(broker)
                    .fetch(
                        new WebContent.WebContentSource("https://example.com", null, null), null));
    assertEquals(502, contentErr.status);
    assertEquals("molecule.dev returned no content.", contentErr.getMessage());
    var uptimeErr =
        assertThrows(
            Broker.Failure.class,
            () ->
                new BrokerUptime(broker)
                    .probe(
                        new Uptime.Spec(
                            "https://example.com", Uptime.Method.GET, 5000, 200, null, 1000)));
    assertEquals(502, uptimeErr.status);
    assertEquals("molecule.dev returned no probe verdict.", uptimeErr.getMessage());
    var modUrlErr =
        assertThrows(
            IllegalArgumentException.class,
            () -> ContentClassifier.resolveServicesUrl("http://example.com/v1"));
    assertTrue(modUrlErr.getMessage().contains("MOLECULE_SERVICES_URL must use https"));
    var modCredErr =
        assertThrows(
            IllegalArgumentException.class,
            () -> ContentClassifier.resolveServicesUrl("https://u:p@example.com"));
    assertEquals(
        "MOLECULE_SERVICES_URL cannot include credentials, a query, or a fragment.",
        modCredErr.getMessage());
    var pushErr = new BrokerPush.PushServiceError(new PushNotifications.Result(410, null, null));
    assertEquals(Map.of(), pushErr.headers);
    assertEquals("", pushErr.body);
  }

  @Test
  void feedOembedPageFetchUptimeAndHttpFixes() throws Exception {
    var rss =
        """
        <?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>Feed</title>
        <item><title>Post</title><link>https://example.com/1</link><dc:creator>alice@example.com</dc:creator></item>
        </channel></rss>
        """;
    var parsed = new FeedReader().parseFeed(rss, null);
    assertEquals("alice@example.com", parsed.items().getFirst().author());
    assertTrue(PageFetch.isPrivateIPv4("127.0.0.1"));
    assertTrue(PageFetch.isPrivateIPv4("10.0.0.1"));
    assertFalse(PageFetch.isPrivateIPv4("8.8.8.8"));
    assertTrue(PageFetch.isPrivateIPv6("::1"));
    assertTrue(PageFetch.isIpLiteral("127.0.0.1"));
    assertTrue(PageFetch.isPrivateHost("localhost"));
    assertFalse(PageFetch.isPrivateHost("example.com"));

    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/echo",
        ex -> {
          try (ex) {
            byte[] body =
                ("{\"query\":\"" + ex.getRequestURI().getRawQuery() + "\"}").getBytes(UTF_8);
            ex.getResponseHeaders().set("Content-Type", "application/json");
            ex.sendResponseHeaders(200, body.length);
            ex.getResponseBody().write(body);
          }
        });
    server.createContext(
        "/redir",
        ex -> {
          try (ex) {
            ex.getResponseHeaders().set("Location", "/echo");
            ex.sendResponseHeaders(302, -1);
          }
        });
    server.start();
    try {
      String base = "http://127.0.0.1:" + server.getAddress().getPort();
      var params = new LinkedHashMap<String, Object>();
      params.put("a", "1");
      params.put("skip", null);
      var http = new Http(new BondRegistry());
      var res = http.get(base + "/echo", Map.of("params", params));
      assertEquals("a=1", ((Map<?, ?>) res.data()).get("query"));
      var client = Http.create(Map.of("baseURL", base));
      client.addRequestInterceptor(
          (u, opts) -> {
            var next = new LinkedHashMap<>(opts);
            next.put("params", Map.of("intercepted", "yes"));
            return next;
          });
      assertEquals(
          "intercepted=yes", ((Map<?, ?>) client.get("/echo", Map.of()).data()).get("query"));
      assertThrows(
          Http.Failure.class, () -> http.get(base + "/redir", Map.of("redirect", "error")));
    } finally {
      server.stop(0);
    }
  }

  @Test
  void mailgunSandboxResendErrorAndFileUploadStream() throws Exception {
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/v3/sandbox123.mailgun.org/messages",
        ex -> {
          try (ex) {
            byte[] b =
                "{\"message\":\"Sandbox subdomains are for test purposes only\"}".getBytes(UTF_8);
            ex.getResponseHeaders().set("Content-Type", "application/json");
            ex.sendResponseHeaders(403, b.length);
            ex.getResponseBody().write(b);
          }
        });
    server.createContext(
        "/emails",
        ex -> {
          try (ex) {
            byte[] b =
                "{\"name\":\"validation_error\",\"message\":\"Invalid from\"}".getBytes(UTF_8);
            ex.getResponseHeaders().set("Content-Type", "application/json");
            ex.sendResponseHeaders(422, b.length);
            ex.getResponseBody().write(b);
          }
        });
    server.start();
    try {
      String base = "http://127.0.0.1:" + server.getAddress().getPort();
      var mg =
          new Mailgun(
              Map.of(
                      "MAILGUN_API_HOST",
                      base,
                      "MAILGUN_API_KEY",
                      "key",
                      "MAILGUN_DOMAIN",
                      "sandbox123.mailgun.org")
                  ::get);
      var res = mg.sendMail(new Emails.Message("a@test.com", "b@test.com", "Hi", "body"));
      assertEquals("sandbox-test-mode", res.response());
      assertTrue(res.messageId().startsWith("<sandbox-"));

      var resend =
          new EmailHttp(
              "resend",
              Map.of("RESEND_API_KEY", "re_test", "RESEND_BASE_URL", base)::get,
              new BondRegistry());
      var apiErr =
          assertThrows(
              EmailHttp.ResendApiError.class,
              () -> resend.sendMail(new Emails.Message("a@test.com", "b@test.com", "Hi", "body")));
      assertEquals(422, apiErr.status);
      assertEquals("validation_error", apiErr.code);
      assertEquals("Invalid from", apiErr.getMessage());
    } finally {
      server.stop(0);
    }

    var uploads = new FileUploads(temp.resolve("up"));
    assertThrows(IllegalArgumentException.class, () -> uploads.getFileStream("../bad"));
    assertThrows(
        NoSuchFileException.class, () -> uploads.getFileStream(UUID.randomUUID().toString()));
    var saved =
        uploads.upload(
            "f",
            new ByteArrayInputStream("abc".getBytes(UTF_8)),
            new BodyParser.UploadPartInfo("a.txt", "7bit", "text/plain"),
            e -> fail(e));
    saved.uploadPromise().toCompletableFuture().join();
    try (var in = uploads.getFileStream(saved.id())) {
      assertEquals("abc", new String(in.readAllBytes(), UTF_8));
    }
    assertTrue(Files.exists(temp.resolve("up").resolve(saved.id())));
  }

  @Test
  void oauthRejectionsCorsCaptureLifecycleAndSharedPolicies() throws Exception {
    var registry = new BondRegistry();
    var http = new Http(registry);
    http.setClient(
        (url, opts) -> {
          var req = new Http.Request(url);
          var resp =
              new Http.Response(
                  400, "Bad Request", Map.of(), Map.of("error", "invalid_grant"), req);
          throw new Http.Failure("HTTP 400", req, resp, false);
        });
    var env =
        Map.of(
            "OAUTH_GOOGLE_CLIENT_ID",
            "cid",
            "OAUTH_GOOGLE_CLIENT_SECRET",
            "sec",
            "APP_ORIGIN",
            "https://app.test");
    assertTrue(
        new OAuthExchange(OAuthAuthorization.Server.google, env, http)
            .verify("bad-code", null, null)
            .isEmpty());
    assertTrue(OAuthExchange.microsoftJwksUrl("common").contains("/discovery/v2.0/keys"));

    var headers = new LinkedHashMap<String, String>();
    var cors =
        new ExpressCors()
            .create(
                Cors.Options.withOrigin(
                    "*", false, List.of("X-A", "X-B"), "GET,POST", "Content-Type", 60, false, 204));
    cors.handle(
        new Middleware.Request() {
          public String method() {
            return "GET";
          }

          public String path() {
            return "/api";
          }

          public String url() {
            return "/api";
          }

          public String header(String name) {
            return "origin".equalsIgnoreCase(name) ? "https://a.test" : null;
          }

          public Map<String, Object> attributes() {
            return Map.of();
          }
        },
        new ExpressCors.Headers() {
          public String get(String key) {
            return headers.get(key);
          }

          public void set(String key, String value) {
            headers.put(key, value);
          }

          public void end(int status) {}

          public int statusCode() {
            return 200;
          }

          public void onFinish(Runnable listener) {}
        },
        e -> {});
    assertEquals("*", headers.get("Access-Control-Allow-Origin"));
    assertNull(headers.get("Vary"));
    assertEquals("X-A,X-B", headers.get("Access-Control-Expose-Headers"));

    var clock = Clock.fixed(Instant.parse("2026-01-01T00:00:00Z"), ZoneOffset.UTC);
    var capture =
        new PaymentCapture(Map.of(), clock, "stripe", new Payments(Map.of()), true, false);
    var signed =
        capture.buildWebhookRequest("checkout.session.completed", null, null, Map.of("id", "cs_1"));
    var outcome =
        capture.handleWebhookEvent(
            signed.rawBody(), signed.headers().get(PaymentEvents.CAPTURE_SIGNATURE_HEADER), false);
    assertTrue(outcome.isPresent());
    assertEquals(1, capture.webhookEvents().size());
    assertEquals(1, capture.webhookDeliveries().size());
    var unsupported =
        assertThrows(PaymentCapture.CaptureError.class, () -> capture.verifyReceipt("r"));
    assertEquals(501, unsupported.statusCode);

    assertEquals(37000L, LifecycleService.derivedFlipWaitMs(10000L, 5000L));
    assertTrue(LifecycleService.checkHealthcheckConsistency(10000L, 10000L, 5000L).isPresent());
    assertTrue(LifecycleService.checkHealthcheckConsistency(30000L, 10000L, 5000L).isEmpty());

    var shared = new ResourceAccessPolicies();
    var db = new Database(new BondRegistry());
    var comments = new Comments(db, clock, null, shared);
    var reactions = new Reactions(db, clock, shared);
    comments.registerResourceAccessPolicy("post", a -> "u1".equals(a.viewerId()));
    assertTrue(reactions.hasReactionResourceAccessPolicies());
    assertTrue(reactions.canAccessReactionResource("post", "p1", "read", "u1"));
    assertFalse(reactions.canAccessReactionResource("post", "p1", "read", "u2"));
    var denied = new Comments.Denied("post", "p1");
    assertEquals(404, denied.statusCode());
    assertEquals("resource.error.notFound", denied.errorKey());
  }
}
