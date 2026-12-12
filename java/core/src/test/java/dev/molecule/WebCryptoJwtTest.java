package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class WebCryptoJwtTest {
  @Test
  void publishedJwt() throws Exception {
    var secret = UUID.randomUUID().toString();
    var api = new WebCryptoJwt(secret, 120, Clock.systemUTC());
    var payload = new LinkedHashMap<String, Object>();
    payload.put("id", "session");
    payload.put("userId", "user");
    payload.put("deviceId", "device");
    payload.put("name", "Test 世界");
    var mapper = new ObjectMapper();
    var node =
        new ProcessBuilder("node", "../reference/webcrypto-jwt.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    mapper.writeValue(
        node.getOutputStream(),
        Map.of("secret", secret, "token", api.sign(payload), "payload", payload));
    var expected = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var token = expected.required("signed").textValue();
    assertEquals(expected.required("claims"), api.decode(token).orElseThrow());
    assertEquals(expected.required("claims"), api.verify(token).orElseThrow());
    var claims = api.verify(token, Instant.now().getEpochSecond()).orElseThrow();
    assertEquals("device", claims.deviceId());
    assertEquals(120, claims.exp() - claims.iat());
    assertTrue(api.verify(token, claims.exp()).isEmpty());
    var fixed =
        new WebCryptoJwt(
            secret, 120, Clock.fixed(Instant.ofEpochSecond(claims.iat()), ZoneOffset.UTC));
    assertTrue(token.equals(fixed.sign(payload)), "HS256 wire encoding must match npm");
    for (String invalid :
        List.of(
            expected.get("future").textValue(),
            expected.get("wrong").textValue(),
            token + ".x",
            "bad")) assertTrue(api.verify(invalid).isEmpty());
    assertTrue(api.decode("bad").isEmpty());
    assertEquals(
        expected.get("errors").get(0).asText(),
        assertThrows(IllegalArgumentException.class, () -> new WebCryptoJwt("short")).getMessage());
    assertEquals(
        expected.get("errors").get(1).asText(),
        assertThrows(
                IllegalArgumentException.class,
                () -> new WebCryptoJwt(secret, 0, Clock.systemUTC()))
            .getMessage());
  }
}
