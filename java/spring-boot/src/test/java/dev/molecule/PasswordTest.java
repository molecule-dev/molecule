package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class PasswordTest {
  @Test
  void publishedHashes() throws Exception {
    var json = new ObjectMapper();
    var text = "contract-🔐-ä";
    var bcrypt = new PasswordBonds("bcrypt", "10");
    var scrypt = new PasswordBonds("scrypt", null);
    var javaBcrypt = bcrypt.hash(text, 4);
    var javaScrypt = scrypt.encode(text);
    assertTrue(javaBcrypt.startsWith("$2b$04$"));
    assertTrue(javaScrypt.matches("\\$scrypt\\$32768\\$8\\$3\\$[a-f0-9]{32}\\$[a-f0-9]{64}"));
    var client =
        new ProcessBuilder("node", "../reference/passwords.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    json.writeValue(
        client.getOutputStream(), Map.of("text", text, "bcrypt", javaBcrypt, "scrypt", javaScrypt));
    var reference = json.readTree(client.getInputStream());
    assertEquals(0, client.waitFor());
    for (var name : List.of("bcrypt", "scrypt")) {
      var provider = name.equals("bcrypt") ? bcrypt : scrypt;
      var node = reference.required("hashes").required(name);
      var values =
          List.of(
              name.equals("bcrypt") ? javaBcrypt : javaScrypt,
              node.required("hash").textValue(),
              "bad",
              javaBcrypt);
      var actual = new ArrayList<Boolean>();
      for (String hash : values) {
        actual.add(provider.matches(text, hash));
        actual.add(provider.matches(text + "!", hash));
      }
      assertEquals(List.of(true, false, true, false, false, false, true, false), actual);
      assertEquals(node.required("results"), json.valueToTree(actual));
    }
    var errors = reference.required("failures");
    assertEquals(
        errors.get(0).textValue(),
        assertThrows(IllegalArgumentException.class, () -> bcrypt.hash("é".repeat(37), 4))
            .getMessage());
    assertTrue(bcrypt.matches("é".repeat(36), bcrypt.hash("é".repeat(36), 4)));
    for (int i : List.of(3, 17))
      assertEquals(
          errors.get(i == 3 ? 1 : 2).textValue(),
          assertThrows(IllegalArgumentException.class, () -> bcrypt.hash(text, i)).getMessage());
    assertEquals(
        errors.get(3).textValue(),
        assertThrows(IllegalArgumentException.class, () -> bcrypt.compare(text, null))
            .getMessage());
    var registry = new BondRegistry();
    var passwords = new Passwords(registry, null);
    assertEquals(
        reference.required("missing").textValue(),
        assertThrows(IllegalStateException.class, passwords::getProvider).getMessage());
    assertEquals(reference.required("absent").booleanValue(), passwords.hasProvider());
    var rounds = json.createArrayNode();
    passwords.setProvider(
        new Passwords.Provider() {
          public String hash(String input, int cost) {
            rounds.addArray().add(input).add(cost);
            return input;
          }

          public boolean compare(String input, String hash) {
            return input.equals(hash);
          }
        });
    for (String setting : List.of("", "9", "14", "17", "0", "invalid"))
      new Passwords(registry, setting).hash(text);
    passwords.hash(text, 6);
    assertEquals(reference.required("rounds"), rounds);
    assertEquals(reference.required("present").booleanValue(), passwords.hasProvider());
    assertEquals(reference.required("same").booleanValue(), passwords.compare(text, text));
    assertEquals(
        reference.required("different").booleanValue(), passwords.compare(text, "different"));
  }
}
