package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.security.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class PayrollTaxTest {
  @Test
  void publishedTables() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/payroll.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var tax = new PayrollTax(Clock.fixed(Instant.parse("2025-03-01T00:00:00Z"), ZoneOffset.UTC));
    assertEquals(2025, tax.resolveTaxYear(null));
    assertTrue(PayrollTax.isSupportedTaxYear(2024));
    assertEquals(5, data.get("invalid").size());
    for (var entry : data.get("invalid")) {
      assertFalse(PayrollTax.isSupportedTaxYear(entry.get(0).asInt()));
      assertEquals(
          entry.get(1).textValue(),
          assertThrows(
                  IllegalArgumentException.class, () -> tax.resolveTaxYear(entry.get(0).asInt()))
              .getMessage());
    }
    var tables = PayrollTax.tables();
    assertTrue(data.get("tables").size() >= 5);
    data.get("tables")
        .properties()
        .forEach(e -> assertEquals(e.getValue(), tables.get(e.getKey())));
    var fixture = json.readTree(PayrollTax.class.getResourceAsStream("payroll-tax.json"));
    var digest = MessageDigest.getInstance("SHA-256");
    assertEquals(11200, data.get("rows").size());
    assertEquals(fixture.get("cases").asInt(), data.get("rows").size());
    for (var row : data.get("rows")) {
      var input = json.treeToValue(row.get(0), PayrollTax.Input.class);
      var result = tax.calculatePayrollTax(input);
      assertEquals(row.get(1), json.readTree(json.writeValueAsBytes(result)), input::toString);
      assertEquals(row.get(2).asLong(), PayrollTax.stateTaxableWageCents(input));
      var line = new StringJoiner(",", "", "\n");
      for (var value :
          List.of(
              result.federalCents(),
              result.ficaCents(),
              result.medicareCents(),
              result.additionalMedicareCents(),
              result.stateCents(),
              result.preTaxCents(),
              result.taxCents(),
              result.netCents())) line.add(value.toString());
      digest.update(line.toString().getBytes(UTF_8));
    }
    assertEquals(fixture.get("sha256").asText(), HexFormat.of().formatHex(digest.digest()));
    var custom = json.createArrayNode();
    var sample = new PayrollTax.Input(0, 0, "single", "annual", 2025, "Ab", 0, null);
    for (double value : new double[] {-1, 0, 1.3, 1.5, 20.7}) {
      tax.registerStateCalculator("aB", in -> value);
      assertTrue(tax.getStateCalculator("AB").isPresent());
      custom.add(tax.calculateState(sample));
      tax.unregisterStateCalculator("ab");
      assertTrue(tax.getStateCalculator("Ab").isEmpty());
      custom.add(tax.calculateState(sample));
    }
    assertEquals(data.get("custom"), json.readTree(json.writeValueAsBytes(custom)));
  }
}
