package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.BodyParser.*;
import java.io.*;
import java.util.*;
import java.util.concurrent.atomic.*;
import java.util.function.*;
import org.junit.jupiter.api.*;

class UploadsTest {
  private static final ObjectMapper JSON = new ObjectMapper();

  private static UploadOptions options(String type) {
    return new UploadOptions("field", null, null, List.of(type), null, null, null, null);
  }

  @Test
  void publishedContract() throws Exception {
    var proc =
        new ProcessBuilder("node", "../reference/uploads.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = JSON.readTree(proc.getInputStream());
    assertEquals(0, proc.waitFor());
    var registry = new BondRegistry();
    var service = new Uploads(registry);
    assertEquals(
        data.get("absent"),
        JSON.valueToTree(
            List.of(
                service.hasProvider(),
                assertThrows(IllegalStateException.class, service::getProvider).getMessage(),
                new Uploads.UploadAbortedError().getMessage())));
    assertTrue(data.get("rows").size() >= 300);
    for (var row : data.get("rows")) {
      String type = row.get("type").asText();
      boolean allow = row.get("inline").asBoolean();
      assertEquals(row.get("base").asText(), Uploads.baseUploadType(type));
      assertEquals(row.get("blocked").asBoolean(), Uploads.isBlockedUploadType(type));
      assertEquals(row.get("safe").asBoolean(), Uploads.isInlineUploadType(type));
      var error = Uploads.blockedTypeRefusal(new UploadPartInfo(null, "binary", type, allow));
      assertEquals(
          row.get("refusal"),
          JSON.valueToTree(
              error
                  .map(e -> List.of(e.errorKey, e.getMessage(), e.status, e.values))
                  .orElse(null)));
      if (row.get("listed").isNull()) service.receiveUploads(options(type), allow);
      else
        assertEquals(
            row.get("listed").asText(),
            assertThrows(
                    IllegalArgumentException.class,
                    () -> service.receiveUploads(options(type), allow))
                .getMessage());
      var headers = new TreeMap<String, Object>();
      var output = new ByteArrayOutputStream();
      Uploads.sendUpload(
          headers::put,
          output,
          new ByteArrayInputStream(new byte[] {1, 0, -1}),
          new Uploads.SendOptions(
              row.path("filename").asText(null), allow, type, allow ? 3L : null));
      assertEquals(row.get("headers"), JSON.readTree(JSON.writeValueAsBytes(headers)));
      assertEquals(row.get("bytes").asText(), HexFormat.of().formatHex(output.toByteArray()));
    }
    var events = new ArrayList<List<?>>();
    registry.bond(
        "logger", (Logging.Logger) (level, args) -> events.add(List.of(level.name(), args[0])));
    var current = new AtomicReference<Storage>();
    new BodyParser(registry)
        .setUploadParserFactory(
            options -> (req, res, next) -> current.set(options.storage().get()));
    var request = new MiddlewareTest.Request("POST", "/", "/", new HashMap<>());
    for (boolean active : List.of(false, true)) {
      var handler = service.receiveUploads(options("image/gif"), active);
      var provider =
          new Uploads.Provider() {
            public StoredUpload upload(
                String field, InputStream input, UploadPartInfo info, Consumer<Exception> onError) {
              events.add(List.of(field, info.allowActiveTypes()));
              Uploads.blockedTypeRefusal(info).ifPresent(onError);
              return new StoredUpload("x", null);
            }

            public void abortUpload(StoredUpload file) {
              events.add(List.of("abort", file.id()));
            }

            public void deleteFile(String id) {
              if ("bad".equals(id)) throw new IllegalStateException();
              events.add(List.of("delete", id));
            }

            public Optional<InputStream> getFile(String id) {
              return Optional.empty();
            }

            public void ping() {}
          };
      service.setProvider(provider);
      assertTrue(service.hasProvider());
      assertSame(provider, service.getProvider());
      handler.handle(request, null, e -> fail(e));
      var store = current.get();
      for (int i = 0; i < 2; i++)
        store.upload(
            "field",
            null,
            new UploadPartInfo(null, "binary", "text/html"),
            err -> events.add(List.of("refused", ((Uploads.UploadRefusedError) err).status)));
      store.abortUpload(new StoredUpload("abort", null));
      store.deleteFile("gone");
    }
    BodyParser.setParsedUploads(
        request, "images", List.of(new StoredUpload("ok", null), new StoredUpload("bad", null)));
    BodyParser.setParsedUploads(request, "assets", List.of(new StoredUpload("other", null)));
    service.discardUploads(request);
    assertEquals(
        data.get("left"),
        JSON.valueToTree(
            Uploads.getUploads(request, null).stream().map(StoredUpload::id).toList()));
    assertEquals(data.get("events"), JSON.valueToTree(events));
  }
}
