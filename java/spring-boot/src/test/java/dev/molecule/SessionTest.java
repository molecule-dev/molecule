package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.security.*;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.springframework.core.env.*;

class SessionTest {
  private static String pem(Key key, String label) {
    return "-----BEGIN "
        + label
        + " KEY-----\n"
        + Base64.getMimeEncoder(64, new byte[] {10}).encodeToString(key.getEncoded())
        + "\n-----END "
        + label
        + " KEY-----\n";
  }

  @Test
  void publishedSessionTokens() throws Exception {
    var generator = KeyPairGenerator.getInstance("RSA");
    generator.initialize(2048);
    var keys = generator.generateKeyPair();
    var env = new StandardEnvironment();
    String privateKey = pem(keys.getPrivate(), "PRIVATE"),
        publicKey = pem(keys.getPublic(), "PUBLIC");
    env.getPropertySources()
        .addFirst(
            new MapPropertySource(
                "test",
                Map.of(
                    "NODE_ENV",
                    "production",
                    "JWT_PRIVATE_KEY",
                    privateKey.replace("\n", "\\n"),
                    "JWT_PUBLIC_KEY",
                    publicKey)));
    var tokens = RsaSessionTokens.load(env);
    var now = Instant.now().getEpochSecond();
    var claims = new SessionTokens.Claims("session", "user", "device", now, now + 900);
    var signed = tokens.sign(claims);
    var process =
        new ProcessBuilder("node", "../reference/jwt.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    json.writeValue(
        process.getOutputStream(),
        Map.of("privateKey", privateKey, "publicKey", publicKey, "signed", signed));
    var result = json.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
    assertEquals(claims, json.treeToValue(result.required("verified"), SessionTokens.Claims.class));
    assertEquals(claims, tokens.verify(result.required("token").textValue(), now).orElseThrow());
    assertTrue(
        signed.equals(result.required("token").textValue()), "RS256 wire encoding must match npm");
    assertEquals(json.valueToTree(List.of(true, true, true)), result.required("rejected"));
    for (String value :
        List.of(
            result.required("expired").textValue(),
            result.required("future").textValue(),
            "bad-token")) assertTrue(tokens.verify(value, now).isEmpty());
    assertTrue(tokens.verify(signed, now + 900).isEmpty());
    assertTrue(new RsaSessionTokens(generator.generateKeyPair()).verify(signed, now).isEmpty());
  }

  @Test
  void productionRequiresKeys() {
    var env = new StandardEnvironment();
    env.getPropertySources().remove("systemEnvironment");
    env.getPropertySources()
        .addFirst(
            new MapPropertySource(
                "test", Map.of("NODE_ENV", "production", "JWT_KEYS_DIR", "target/absent-keys")));
    assertThrows(IllegalStateException.class, () -> RsaSessionTokens.load(env));
  }
}
