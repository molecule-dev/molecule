package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.net.URI;
import java.net.http.*;
import java.nio.file.*;
import java.util.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

class MultipartTest {
  @TempDir Path temp;

  @RestController
  static class Submit {
    @Bean
    ServletMiddleware.UploadRoute route() {
      return new ServletMiddleware.UploadRoute(
          "POST",
          "/submit",
          new BodyParser.UploadOptions(
              "asset", 8L, 2, List.of("image/*", "text/plain"), true, 2, 6, null),
          false);
    }

    @PostMapping("/submit")
    ResponseEntity<?> upload(
        @RequestAttribute("uploads") Map<String, List<BodyParser.StoredUpload>> uploads,
        @RequestAttribute("body") Map<String, String> fields) {
      return ResponseEntity.status(fields.containsKey("fail") ? 422 : 200)
          .body(
              Map.of(
                  "fields",
                  fields,
                  "files",
                  uploads.get("asset").stream()
                      .map(
                          f ->
                              Map.of(
                                  "filename",
                                  f.filename(),
                                  "fieldname",
                                  f.fieldname(),
                                  "mimetype",
                                  f.mimetype(),
                                  "size",
                                  f.size(),
                                  "encoding",
                                  f.encoding(),
                                  "uploaded",
                                  f.uploaded()))
                      .toList()));
    }
  }

  @Test
  void multipart() throws Exception {
    var proc =
        new ProcessBuilder("node", "../reference/multipart.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var rows = json.readTree(proc.getInputStream());
    assertEquals(0, proc.waitFor());
    assertEquals(18, rows.size());
    var path = temp.resolve("uploads");
    try (var context =
            (ServletWebServerApplicationContext)
                new SpringApplication(BootTest.App.class, Submit.class)
                    .run(
                        "--server.port=0",
                        "--server.address=127.0.0.1",
                        "--SQLITE_PATH=" + temp.resolve("upload.db"),
                        "--molecule.uploads=filesystem",
                        "--FILE_UPLOAD_PATH=" + path);
        var client = HttpClient.newHttpClient()) {
      var url = URI.create("http://127.0.0.1:" + context.getWebServer().getPort() + "/submit");
      int count = 0;
      for (var row : rows) {
        var request =
            HttpRequest.newBuilder(url)
                .header("Content-Type", row.get("type").asText())
                .POST(HttpRequest.BodyPublishers.ofString(row.get("body").asText()))
                .build();
        var res = client.send(request, HttpResponse.BodyHandlers.ofString());
        assertEquals(row.get("status").asInt(), res.statusCode(), row.toString() + res.body());
        assertEquals(row.get("result"), json.readTree(res.body()));
        if (res.statusCode() == 200) count += row.at("/result/files").size();
      }
      try (var entries = Files.list(path)) {
        assertEquals(count, entries.filter(p -> !p.endsWith(".gitignore")).count());
      }
    }
  }
}
