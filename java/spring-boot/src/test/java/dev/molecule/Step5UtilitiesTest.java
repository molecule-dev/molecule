package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class Step5UtilitiesTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  @TempDir Path tempDir;

  private JsonNode runRef() throws Exception {
    var proc =
        new ProcessBuilder("node", "../reference/step5-utilities.mjs")
            .redirectErrorStream(false)
            .start();
    String out = new String(proc.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
    String err = new String(proc.getErrorStream().readAllBytes(), StandardCharsets.UTF_8);
    assertEquals(0, proc.waitFor(), "step5-utilities.mjs failed: " + err);
    String[] lines = out.strip().split("\n");
    return JSON.readTree(lines[lines.length - 1]);
  }

  @Test
  void publishedFormulaAndDataUtilities() throws Exception {
    var ref = runRef();

    // formula-engine
    var feRef = ref.required("formula");
    assertEquals(
        feRef.path("colIdx").asInt(),
        FormulaAndDataUtilities.FormulaEngine.columnLettersToIndex("AA"));
    assertEquals(
        feRef.path("colLet").asText(),
        FormulaAndDataUtilities.FormulaEngine.columnIndexToLetters(26));
    var cellRef = FormulaAndDataUtilities.FormulaEngine.parseCellReference("B12");
    assertEquals(feRef.path("ref").path("col").asInt(), cellRef.col());
    assertEquals(feRef.path("ref").path("row").asInt(), cellRef.row());
    var sheet = new FormulaAndDataUtilities.FormulaEngine.Sheet();
    sheet.setValue("A1", 10);
    sheet.setValue("A2", 20);
    sheet.setFormula("A3", "=SUM(A1:A2)*2");
    assertEquals(feRef.path("a3").asDouble(), ((Number) sheet.getValue("A3")).doubleValue(), 1e-9);
    sheet.setFormula("B1", "=IF(A3>50, AVERAGE(A1:A2), 0)");
    assertEquals(15.0, ((Number) sheet.getValue("B1")).doubleValue(), 1e-9);

    // openapi
    assertEquals(
        ref.path("openapi").path("norm").asText(),
        FormulaAndDataUtilities.OpenApi.normalizePath("/users/:id/posts/:postId"));
    var doc = FormulaAndDataUtilities.OpenApi.defineOpenApi("Demo", "1.0.0");
    FormulaAndDataUtilities.OpenApi.addRouteToDoc(doc, "GET", "/users/:id", "Get user");
    assertEquals("3.1.0", doc.get("openapi"));

    // proxy-agent
    assertEquals(
        ref.path("proxy").path("shouldLocal").asBoolean(),
        FormulaAndDataUtilities.ProxyAgent.shouldProxy(
            "http://localhost:3000",
            Map.of("HTTP_PROXY", "http://proxy:8080", "NO_PROXY", "localhost")));
    assertTrue(
        FormulaAndDataUtilities.ProxyAgent.shouldProxy(
            "https://api.example.com",
            Map.of("HTTPS_PROXY", "http://proxy:8080", "NO_PROXY", "localhost")));

    // database-remote
    var dbRef = ref.required("dbRemote");
    assertEquals(
        dbRef.path("maxRows").asInt(), FormulaAndDataUtilities.RemoteDatabase.DEFAULT_MAX_ROWS);
    assertEquals(
        dbRef.path("timeout").asInt(), FormulaAndDataUtilities.RemoteDatabase.DEFAULT_TIMEOUT_MS);
    assertEquals(
        dbRef.path("mutSelect").asBoolean(),
        FormulaAndDataUtilities.RemoteDatabase.isMutating("SELECT 1"));
    assertEquals(
        dbRef.path("mutInsert").asBoolean(),
        FormulaAndDataUtilities.RemoteDatabase.isMutating("INSERT INTO t VALUES (1)"));
    assertEquals(
        dbRef.path("quote").asText(),
        FormulaAndDataUtilities.RemoteDatabase.quoteIdentifier("users", "postgres"));

    // git-workspace
    var gitRef = ref.required("git");
    var expectedSkips = new ArrayList<String>();
    gitRef.path("skipDirs").forEach(n -> expectedSkips.add(n.asText()));
    assertEquals(
        expectedSkips,
        FormulaAndDataUtilities.GitWorkspace.DEFAULT_SKIP_DIRS.stream().sorted().toList());
    assertEquals(
        gitRef.path("mismatch"),
        JSON.valueToTree(FormulaAndDataUtilities.GitWorkspace.RECONSTRUCTION_MISMATCH_KINDS));

    // imap
    var imapRef = ref.required("imap");
    assertEquals(
        imapRef.path("subj").asText(),
        FormulaAndDataUtilities.ImapClient.normalizeSubject("  Re: Hello  "));
    assertEquals(
        List.of("\\Seen", "\\Flagged"),
        FormulaAndDataUtilities.ImapClient.normalizeFlags(List.of("\\Seen", "\\Flagged")));
    assertEquals(
        "hello@example.com",
        FormulaAndDataUtilities.ImapClient.parseHeaders("From: hello@example.com\r\nSubject: Hi")
            .get("from"));
  }

  @Test
  void publishedDocumentAndPassUtilities() throws Exception {
    var ref = runRef();

    // export-pptx
    var pptxRef = ref.required("pptx");
    assertEquals(
        pptxRef.path("mime").asText(), DocumentAndPassUtilities.ExportPptx.PPTX_CONTENT_TYPE);
    assertEquals(
        pptxRef.path("safeFile").asText(),
        DocumentAndPassUtilities.ExportPptx.sanitizeFilename("../deck: 1?.pptx"));
    byte[] pngMagic = new byte[] {(byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A};
    assertEquals(
        pptxRef.path("pngSniff").asText(),
        DocumentAndPassUtilities.ExportPptx.sniffImageMime(pngMagic));
    assertThrows(
        IllegalArgumentException.class,
        () ->
            DocumentAndPassUtilities.ExportPptx.assertSafeImageFormat(
                "<svg></svg>".getBytes(StandardCharsets.UTF_8)));
    byte[] deck =
        DocumentAndPassUtilities.ExportPptx.exportPptx(
            "Quarterly",
            List.of(new DocumentAndPassUtilities.ExportPptx.Slide("Slide 1", "Hello")));
    assertTrue(deck.length > 100);
    assertEquals('P', deck[0]);
    assertEquals('K', deck[1]);

    // wallet-pass
    var wpRef = ref.required("wallet");
    assertEquals(
        wpRef.path("mime").asText(), DocumentAndPassUtilities.WalletPass.PKPASS_CONTENT_TYPE);
    assertEquals(
        wpRef.path("crc").asLong(),
        DocumentAndPassUtilities.WalletPass.crc32("123456789".getBytes(StandardCharsets.UTF_8)));
    assertEquals(
        wpRef.path("sha1").asText(),
        DocumentAndPassUtilities.WalletPass.sha1Hex("hello".getBytes(StandardCharsets.UTF_8)));
    byte[] pkpass =
        DocumentAndPassUtilities.WalletPass.createApplePass(
            Map.of("description", "Ticket"), Map.of());
    assertEquals('P', pkpass[0]);
    var kp = Jwt.generateKeyPairSync();
    String walletJwt =
        DocumentAndPassUtilities.WalletPass.createGoogleWalletJwt(
            "issuer@example.com", Map.of("genericObjects", List.of()), kp.privateKey());
    assertEquals(3, walletJwt.split("\\.").length);

    // canvas-render
    var cRef = ref.required("canvas");
    assertEquals(cRef.path("png").asText(), DocumentAndPassUtilities.CanvasRender.PNG_CONTENT_TYPE);
    assertEquals(cRef.path("svg").asText(), DocumentAndPassUtilities.CanvasRender.SVG_CONTENT_TYPE);
    assertEquals(cRef.path("pdf").asText(), DocumentAndPassUtilities.CanvasRender.PDF_CONTENT_TYPE);
    var doc =
        new DocumentAndPassUtilities.CanvasRender.Document(
            120,
            80,
            "#ffffff",
            List.of(
                new DocumentAndPassUtilities.CanvasRender.Element(
                    "rect", 10, 10, 40, 20, "#ff0000", null),
                new DocumentAndPassUtilities.CanvasRender.Element(
                    "text", 10, 50, 0, 0, "#000000", "Hi")));
    assertTrue(DocumentAndPassUtilities.CanvasRender.renderSvg(doc).contains("<svg"));
    byte[] png = DocumentAndPassUtilities.CanvasRender.renderPng(doc);
    assertEquals("image/png", DocumentAndPassUtilities.ExportPptx.sniffImageMime(png));
    byte[] pdf = DocumentAndPassUtilities.CanvasRender.renderPdf(doc);
    assertTrue(new String(pdf, 0, 5, StandardCharsets.US_ASCII).startsWith("%PDF-"));
  }

  @Test
  void publishedMediaRenderUtilities() throws Exception {
    var ref = runRef();

    // image-compositor
    var compRef = ref.required("compositor");
    assertEquals(
        compRef.path("clamp").asInt(), MediaRenderUtilities.ImageCompositor.clamp(300, 0, 255));
    var css = MediaRenderUtilities.ImageCompositor.parseCssColor("#ff8000");
    assertEquals(compRef.path("css").path("r").asInt(), css.r());
    assertEquals(compRef.path("css").path("g").asInt(), css.g());
    assertEquals(compRef.path("css").path("b").asInt(), css.b());
    assertEquals(
        compRef.path("mime").asText(),
        MediaRenderUtilities.ImageCompositor.contentTypeForFormat("png"));
    assertEquals(
        compRef.path("ext").asText(),
        MediaRenderUtilities.ImageCompositor.extensionForFormat("jpeg"));

    // animation-renderer
    var animRef = ref.required("animation");
    assertEquals(
        animRef.path("lerp").asDouble(),
        MediaRenderUtilities.AnimationRenderer.lerp(0, 100, 0.25),
        1e-9);
    assertEquals(
        animRef.path("color").asText(),
        MediaRenderUtilities.AnimationRenderer.lerpColor("#000000", "#ffffff", 0.5));
    assertEquals(
        "5.7.4",
        MediaRenderUtilities.AnimationRenderer.toLottie("intro", 640, 480, 30, 90).get("v"));

    // audio-render
    var audRef = ref.required("audio");
    assertEquals(
        audRef.path("queue").asText(), MediaRenderUtilities.AudioRender.DEFAULT_AUDIO_RENDER_QUEUE);
    assertEquals(
        audRef.path("travTrue").asBoolean(),
        MediaRenderUtilities.AudioRender.hasTraversalSegment("../a"));
    assertEquals(
        audRef.path("travFalse").asBoolean(),
        MediaRenderUtilities.AudioRender.hasTraversalSegment("a/b.wav"));
    var store = new MediaRenderUtilities.AudioRender.JobStore();
    store.register("j1", "mp3", "out.mp3");
    store.update("j1", "done", null);
    assertEquals("done", store.get("j1").orElseThrow().status());

    // video-render
    var vidRef = ref.required("video");
    assertEquals(
        vidRef.path("prog").asDouble(),
        MediaRenderUtilities.VideoRender.parseFfmpegProgressSeconds(
            "frame=  120 fps=30 time=00:01:23.45 bitrate=1000kbits/s"),
        1e-6);
    assertThrows(
        IllegalArgumentException.class,
        () -> MediaRenderUtilities.VideoRender.assertEvenDimension(101, "width"));
    assertFalse(
        MediaRenderUtilities.VideoRender.buildFfmpegArgs(
                "in.mp4", "out.mp4", "mp4", "libx264", 1280, 720)
            .isEmpty());
  }
}
