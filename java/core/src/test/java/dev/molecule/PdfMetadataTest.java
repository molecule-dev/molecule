package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.time.*;
import java.util.*;
import org.apache.pdfbox.pdmodel.*;
import org.junit.jupiter.api.Test;

class PdfMetadataTest {
  @Test
  void localMetadata() throws Exception {
    var service = new BrokerPdf(new Broker(new Http(new BondRegistry()), null, null, null));
    var node =
        new ProcessBuilder("node", "../reference/pdf-metadata.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    try (var out = node.outputWriter();
        var in = node.inputReader()) {
      for (int i = 1; i <= 8; i++) {
        var buffer = new ByteArrayOutputStream();
        try (var doc = new PDDocument()) {
          for (int n = 0; n < i; n++) doc.addPage(new PDPage());
          var info = doc.getDocumentInformation();
          if (i % 2 == 0) {
            info.setTitle("Résumé " + i);
            info.setAuthor("A B");
            info.setSubject("Unicode Δ");
            info.setCreator("Fixture");
            info.setCreationDate(
                GregorianCalendar.from(ZonedDateTime.parse("2024-01-03T11:00:00+05:00")));
            info.setModificationDate(
                GregorianCalendar.from(ZonedDateTime.parse("2025-03-15T00:00:00Z")));
          }
          doc.save(buffer);
        }
        var bytes = buffer.toByteArray();
        out.write(Base64.getEncoder().encodeToString(bytes));
        out.newLine();
        out.flush();
        var row = mapper.readTree(in.readLine());
        assertEquals(row.get(0).asDouble(), service.getPageCount(bytes));
        var expected = row.get(1);
        var actual = service.getMetadata(bytes);
        assertEquals(expected.get("pageCount").asDouble(), actual.pageCount());
        assertEquals(expected.path("title").textValue(), actual.title());
        assertEquals(expected.path("author").textValue(), actual.author());
        assertEquals(expected.path("subject").textValue(), actual.subject());
        assertEquals(expected.path("creator").textValue(), actual.creator());
        assertEquals(
            expected.has("creationDate")
                ? Instant.parse(expected.get("creationDate").asText())
                : null,
            actual.creationDate());
        assertEquals(
            expected.has("modificationDate")
                ? Instant.parse(expected.get("modificationDate").asText())
                : null,
            actual.modificationDate());
      }
    }
    assertEquals(0, node.waitFor());
  }
}
