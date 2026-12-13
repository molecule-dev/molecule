package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;

class Step8FinalBondsTest {
  private static final ObjectMapper JSON = new ObjectMapper();

  private static JsonNode runRef() throws Exception {
    var proc =
        new ProcessBuilder("node", "../reference/step8-final-bonds.mjs")
            .redirectErrorStream(false)
            .start();
    String out = new String(proc.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
    String err = new String(proc.getErrorStream().readAllBytes(), StandardCharsets.UTF_8);
    assertEquals(0, proc.waitFor(), "step8-final-bonds.mjs failed: " + err);
    String[] lines = out.strip().split("\n");
    return JSON.readTree(lines[lines.length - 1]);
  }

  @Test
  void publishedSandboxHostingGitAndDeployBonds() throws Exception {
    var ref = runRef().required("sandboxHosting");
    assertTrue(ref.path("hasDockerSb").asBoolean());
    assertTrue(ref.path("hasModal").asBoolean());
    assertEquals(
        ref.path("e2bCidrCount").asInt(), SandboxAndHostingBonds.E2B_NON_PUBLIC_IPV4_CIDRS.size());
    assertEquals("inconclusive", SandboxAndHostingBonds.classifyE2bEgress(false, false, false));
    assertEquals("filtered", SandboxAndHostingBonds.classifyE2bEgress(true, false, false));
    assertEquals(ref.path("flyPref").asText(), SandboxAndHostingBonds.FLY_TEMPLATE_PREFIX);
    assertEquals(ref.path("flyReg").asText(), SandboxAndHostingBonds.FLY_TEMPLATE_REGION);
    assertEquals(
        ref.path("flyBlocked").asInt(), SandboxAndHostingBonds.FLY_EGRESS_PROBE_EXIT_BLOCKED);
    assertEquals(
        ref.path("flyReached").asInt(), SandboxAndHostingBonds.FLY_EGRESS_PROBE_EXIT_REACHED);
    assertEquals(
        ref.path("sprName").asText(), SandboxAndHostingBonds.spriteNameFor("mol", "proj-1"));
    assertEquals(ref.path("sprStatus").asText(), SandboxAndHostingBonds.mapSpriteStatus("running"));
    assertEquals(
        List.of("-p", "127.0.0.1::3000"), SandboxAndHostingBonds.dockerPublishPorts(List.of(3000)));

    assertEquals(ref.path("crApi").asText(), SandboxAndHostingBonds.CLOUD_RUN_API);
    assertEquals(ref.path("crLabel").asText(), SandboxAndHostingBonds.MODEL_HOSTING_MANAGED_LABEL);
    assertEquals(ref.path("mdPref").asText(), SandboxAndHostingBonds.MODEL_DOCKER_CONTAINER_PREFIX);
    assertEquals(ref.path("kyApi").asText(), SandboxAndHostingBonds.KOYEB_API);
    assertEquals(ref.path("rpRest").asText(), SandboxAndHostingBonds.RUNPOD_REST);
    assertEquals(ref.path("rpGql").asText(), SandboxAndHostingBonds.RUNPOD_GRAPHQL);
    assertEquals(
        "https://ws--app-fn.modal.run", SandboxAndHostingBonds.modalEndpointUrl("ws", "app", "fn"));
    assertArrayEquals(
        new String[] {"nginx", "1.25"}, SandboxAndHostingBonds.splitDockerImage("nginx:1.25"));

    assertEquals(ref.path("drFlyDur").asLong(), SandboxAndHostingBonds.parseFlyDurationMs("15s"));
    assertEquals(
        ref.path("drSbPoll").asInt(), SandboxAndHostingBonds.DEFAULT_SANDBOX_READINESS_POLL_MS);
    assertEquals(
        ref.path("drSbTimeout").asInt(),
        SandboxAndHostingBonds.DEFAULT_SANDBOX_READINESS_TIMEOUT_MS);
    assertEquals(
        ref.path("s3Html").asText(), SandboxAndHostingBonds.s3ContentTypeFor("index.html"));
    assertEquals(ref.path("s3Js").asText(), SandboxAndHostingBonds.s3ContentTypeFor("app.js"));
    assertEquals(ref.path("s3Bad").asText(), SandboxAndHostingBonds.invalidSitePath("../secret"));

    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/",
        ex -> {
          byte[] bytes = "{\"id\":1,\"name\":\"demo\"}".getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, bytes.length);
          ex.getResponseBody().write(bytes);
          ex.close();
        });
    server.start();
    try {
      String base = "http://127.0.0.1:" + server.getAddress().getPort();
      for (String gp : List.of("github", "gitlab", "gitea", "smolforge")) {
        assertEquals(
            "demo",
            SandboxAndHostingBonds.GitProviderClients.createRepo(gp, base, "tok", "demo", true)
                .path("name")
                .asText());
      }
    } finally {
      server.stop(0);
    }
  }

  @Test
  void publishedHttpLoggerPushTemplateAndMediaBonds() throws Exception {
    var ref = runRef().required("httpMedia");
    assertTrue(ref.path("hasAxios").asBoolean());
    assertTrue(ref.path("hasFetch").asBoolean());
    assertTrue(ref.path("hasPino").asBoolean());
    assertTrue(ref.path("hasWinston").asBoolean());
    assertTrue(ref.path("hasFcm").asBoolean());
    assertTrue(ref.path("hasWebPush").asBoolean());
    assertTrue(ref.path("hasHb").asBoolean());
    assertTrue(ref.path("hasMjml").asBoolean());
    assertTrue(ref.path("hasSharp").asBoolean());
    assertTrue(ref.path("hasPdfKit").asBoolean());
    assertTrue(ref.path("hasPdfPup").asBoolean());

    assertEquals(
        ref.path("relMaxRedir").asInt(), HttpLoggerAndMediaBonds.RELAY_DEFAULT_MAX_REDIRECTS);
    assertEquals(ref.path("relUrlEnv").asText(), HttpLoggerAndMediaBonds.RELAY_URL_ENV);
    assertEquals(ref.path("relCredEnv").asText(), HttpLoggerAndMediaBonds.RELAY_CREDENTIAL_ENV);
    assertNotNull(
        HttpLoggerAndMediaBonds.createHttpClient("axios", "https://example.com", Map.of()));
    assertEquals(
        "GET",
        HttpLoggerAndMediaBonds.buildRelayEnvelope("GET", "https://x", Map.of(), null)
            .get("method"));

    var logger =
        new HttpLoggerAndMediaBonds.StructuredLogger("pino", Map.of("svc", "api"))
            .child(Map.of("req", "1"));
    logger.log("info", "started", Map.of("port", 4000));
    assertEquals(1, logger.records().size());

    var fcmMsg = HttpLoggerAndMediaBonds.buildFcmMessage("tok-1", "Hi", "Body", Map.of("k", "v"));
    assertTrue(fcmMsg.containsKey("message"));
    var kp = Jwt.generateKeyPairSync();
    assertEquals(
        3,
        HttpLoggerAndMediaBonds.buildFcmServiceAccountJwt(
                "sa@proj.iam.gserviceaccount.com", kp.privateKey())
            .split("\\.")
            .length);

    assertEquals(
        "Hello Ada! [1][2]",
        HttpLoggerAndMediaBonds.renderHandlebars(
            "Hello {{name}}! {{#if show}}{{#each items}}[{{this}}]{{/each}}{{/if}}",
            Map.of("name", "Ada", "show", true, "items", List.of(1, 2))));
    assertTrue(
        HttpLoggerAndMediaBonds.compileMjml(
                "<mjml><mj-body><mj-section><mj-column><mj-text>Hi</mj-text></mj-column></mj-section></mj-body></mjml>")
            .contains("<div>Hi</div>"));

    var expectedFmts = new ArrayList<String>();
    ref.path("jimpFormats").forEach(f -> expectedFmts.add(f.asText()));
    assertEquals(expectedFmts, HttpLoggerAndMediaBonds.JIMP_SUPPORTED_FORMATS);
    byte[] srcPng =
        DocumentAndPassUtilities.CanvasRender.renderPng(
            new DocumentAndPassUtilities.CanvasRender.Document(16, 16, "#ff0000", List.of()));
    byte[] resized = HttpLoggerAndMediaBonds.resizeImage(srcPng, 8, 8, "png");
    assertEquals("image/png", DocumentAndPassUtilities.ExportPptx.sniffImageMime(resized));

    byte[] pdf = HttpLoggerAndMediaBonds.generatePdfFromText("Molecule Java PDF");
    assertEquals(ref.path("pdfjsMaxPages").asInt(), HttpLoggerAndMediaBonds.PDFJS_MAX_PAGES);
    assertTrue(HttpLoggerAndMediaBonds.extractPdfText(pdf).contains("Molecule Java PDF"));
    assertEquals(ref.path("scrMaxVp").asInt(), HttpLoggerAndMediaBonds.SCREENSHOT_MAX_VIEWPORT);

    var article =
        HttpLoggerAndMediaBonds.extractReadable(
            "<html><head><title>Hi</title></head><body><p>Body text</p></body></html>");
    assertEquals(ref.path("readTitle").asText(), article.title());
    assertTrue(article.textContent().contains("Body text"));

    String hls =
        HttpLoggerAndMediaBonds.generateHlsMediaPlaylist(
            List.of(new HttpLoggerAndMediaBonds.HlsSegment("seg0.ts", 6)), 6, 0, true);
    assertEquals(ref.path("hlsHeader").asText(), hls.split("\n")[0]);
  }

  @Test
  void publishedSaasAndDomainBonds() throws Exception {
    var ref = runRef().required("saasDomain");
    assertTrue(ref.path("hasCalG").asBoolean());
    assertTrue(ref.path("hasCalM").asBoolean());
    assertTrue(ref.path("hasShipEp").asBoolean());
    assertTrue(ref.path("hasShipSh").asBoolean());
    assertTrue(ref.path("hasZoom").asBoolean());
    assertTrue(ref.path("hasDaily").asBoolean());
    assertTrue(ref.path("hasLivekit").asBoolean());
    assertTrue(ref.path("hasRx").asBoolean());
    assertTrue(ref.path("hasNut").asBoolean());
    assertTrue(ref.path("hasEsign").asBoolean());
    assertTrue(ref.path("hasKyc").asBoolean());
    assertTrue(ref.path("hasSupa").asBoolean());
    assertTrue(ref.path("hasSentry").asBoolean());
    assertTrue(ref.path("hasOAuthGen").asBoolean());
    assertTrue(ref.path("hasSecMol").asBoolean());

    // Calendar free slots
    var free =
        SaasAndDomainBonds.computeFreeSlots(
            Instant.parse("2026-01-01T09:00:00Z"),
            Instant.parse("2026-01-01T12:00:00Z"),
            List.of(
                new SaasAndDomainBonds.TimeWindow(
                    Instant.parse("2026-01-01T10:00:00Z"), Instant.parse("2026-01-01T11:00:00Z"))));
    assertEquals(2, free.size());

    // LiveKit token, Wearables, CSV, Stripe KYC sig, Generic OAuth
    assertEquals(
        3,
        SaasAndDomainBonds.createLiveKitToken("api-k", "fixture-" + "0".repeat(12), "room-1", "u1")
            .split("\\.")
            .length);
    assertEquals(ref.path("fitName").asText(), SaasAndDomainBonds.FITBIT_PROVIDER_NAME);
    assertEquals(ref.path("fitStage").asText(), SaasAndDomainBonds.mapFitbitSleepStage("deep"));
    assertEquals(ref.path("ouraName").asText(), SaasAndDomainBonds.OURA_PROVIDER_NAME);
    assertEquals(ref.path("ouraPhase").asText(), SaasAndDomainBonds.mapOuraSleepPhaseDigit("1"));

    var parsedCsv = SaasAndDomainBonds.parseCsv("a,b\n1,2\n3,4");
    assertEquals(ref.path("csvParsed"), JSON.valueToTree(parsedCsv));
    var csvRow = new LinkedHashMap<String, Object>();
    csvRow.put("a", "1");
    csvRow.put("b", "2");
    assertEquals(ref.path("csvFmt").asText(), SaasAndDomainBonds.formatCsv(List.of(csvRow)));

    // Stripe Identity webhook HMAC signature verification
    String payload = "{\"id\":\"vs_1\"}";
    String secret = "whsec_test";
    var mac = javax.crypto.Mac.getInstance("HmacSHA256");
    mac.init(
        new javax.crypto.spec.SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
    String sig =
        HexFormat.of()
            .formatHex(mac.doFinal(("1700000000." + payload).getBytes(StandardCharsets.UTF_8)));
    assertTrue(SaasAndDomainBonds.verifyStripeSignature(payload, "t=1700000000,v1=" + sig, secret));
    assertFalse(
        SaasAndDomainBonds.verifyStripeSignature(payload, "t=1700000000,v1=deadbeef", secret));

    assertTrue(
        SaasAndDomainBonds.buildGenericOAuthUrl(
                "https://idp.example/auth", "cid", "https://app/cb", "openid", "st1")
            .contains("client_id=cid"));

    // Stub server for shipping, video, domain APIs
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/",
        ex -> {
          byte[] bytes = "{\"ok\":true}".getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, bytes.length);
          ex.getResponseBody().write(bytes);
          ex.close();
        });
    server.start();
    try {
      String base = "http://127.0.0.1:" + server.getAddress().getPort();
      assertTrue(
          SaasAndDomainBonds.createShipment("easypost", base, "k", Map.of())
              .path("ok")
              .asBoolean());
      assertTrue(
          SaasAndDomainBonds.createShipment("shippo", base, "k", Map.of()).path("ok").asBoolean());
      assertTrue(
          SaasAndDomainBonds.createVideoMeetingOrRoom("zoom", base, "k", "Standup")
              .path("ok")
              .asBoolean());
      assertTrue(
          SaasAndDomainBonds.createVideoMeetingOrRoom("daily-co", base, "k", "room-a")
              .path("ok")
              .asBoolean());
      assertTrue(
          SaasAndDomainBonds.callDomainApi(base, "/v1/ping", Map.of(), Map.of())
              .path("ok")
              .asBoolean());
    } finally {
      server.stop(0);
    }
  }
}
