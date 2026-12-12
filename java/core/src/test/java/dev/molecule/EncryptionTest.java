package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.security.SecureRandom;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.function.Executable;

class EncryptionTest {
  private static final String CONTEXT = "tenant:é", TEXT = "秘密🚴";

  private static String key() {
    byte[] data = new byte[32];
    new SecureRandom().nextBytes(data);
    return HexFormat.of().formatHex(data);
  }

  private static byte[] input(int n) {
    var value = new byte[n];
    Arrays.fill(value, (byte) 0x71);
    return value;
  }

  private static byte[] flip(byte[] data, int index) {
    var copy = data.clone();
    copy[index] ^= 1;
    return copy;
  }

  private static String failure(Executable fn) {
    return assertThrows(IllegalArgumentException.class, fn).getMessage();
  }

  @Test
  void publishedKeyringsAndStreams() throws Exception {
    var mapper = new ObjectMapper();
    var api = new Encryption(new BondRegistry());
    assertFalse(api.hasProvider());
    String missing = assertThrows(IllegalStateException.class, api::getProvider).getMessage();
    String key = key(), next = key(), prior = key();
    var samples = new ArrayList<Map<String, Object>>();
    var providers =
        List.of(
            new WebCrypto(key, 3, Map.of(7, prior), null),
            new AesEncryption(key, 3, Map.of(7, prior), 4096));
    for (var provider : providers) {
      boolean aes = provider instanceof AesEncryption;
      assertEquals(aes, Encryption.hasStreamEncryption(provider));
      api.setProvider(provider);
      assertTrue(api.hasProvider());
      assertSame(provider, api.getProvider());
      String before = api.encrypt(TEXT, CONTEXT);
      assertThrows(SecurityException.class, () -> api.decrypt(before, "other"));
      var errors =
          List.of(
              failure(() -> api.rotateKey(next, key)),
              failure(() -> api.decrypt("bad", null)),
              failure(() -> api.decrypt(before.replace("v3", "v4"), CONTEXT)),
              failure(
                  () -> {
                    if (aes) new AesEncryption("bad");
                    else new WebCrypto("bad");
                  }),
              failure(
                  () -> {
                    if (aes) new AesEncryption(key, -1, Map.of(), 4096);
                    else new WebCrypto(key, -1, Map.of(), null);
                  }),
              failure(
                  () -> {
                    if (aes) new AesEncryption(key, 1, Map.of(1, key), 4096);
                    else new WebCrypto(key, 1, Map.of(1, key), null);
                  }));
      api.rotateKey(key, next);
      String after = api.encrypt("", CONTEXT);
      assertTrue(after.startsWith("v8:"));
      assertEquals(TEXT, api.decrypt(before, CONTEXT));
      var hash = api.hash(TEXT);
      var checks =
          List.of(hash, hash.toUpperCase(Locale.ROOT), "x", api.hash("other")).stream()
              .map(h -> api.verify(TEXT, h))
              .toList();
      samples.add(
          Map.of(
              "before", before, "after", after, "hash", hash, "checks", checks, "errors", errors));
    }
    var aes = new AesEncryption(key);
    var sizes = List.of(0, 1, 4095, 4096, 4097, 8201);
    var streams = new ArrayList<Map<String, Object>>();
    for (int size : sizes) {
      var out = new ByteArrayOutputStream();
      aes.encryptStream(new ByteArrayInputStream(input(size)), out, CONTEXT, 4096);
      streams.add(Map.of("sealed", out.toByteArray(), "size", size));
    }
    var sealed = (byte[]) streams.getLast().get("sealed");
    var invalid =
        List.of(
            Arrays.copyOf(sealed, 22),
            flip(sealed, 0),
            flip(sealed, 8),
            flip(sealed, 10),
            flip(sealed, 46),
            flip(sealed, 54),
            flip(sealed, 4167),
            Arrays.copyOf(sealed, 4166),
            flip(sealed, sealed.length - 1));
    var node =
        new ProcessBuilder("node", "../reference/encryption.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    mapper.writeValue(
        node.getOutputStream(),
        Map.of(
            "keys",
            List.of(key, next, prior),
            "samples",
            samples,
            "streams",
            streams,
            "invalid",
            invalid));
    var result = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    assertEquals(missing, result.required("missing").asText());
    assertEquals(Encryption.ENCRYPTED_STREAM_FORMAT, result.required("format").asText());
    assertEquals(Encryption.ENCRYPTION_STREAM_ERROR_NAME, result.required("error").asText());
    for (int i = 0; i < providers.size(); i++) {
      api.setProvider(providers.get(i));
      var data = result.required("providers").required(i);
      assertEquals(TEXT, api.decrypt(data.get("before").asText(), CONTEXT));
      assertEquals("", api.decrypt(data.get("after").asText(), CONTEXT));
      for (String field : List.of("hash", "checks", "errors"))
        assertEquals(data.required(field), mapper.valueToTree(samples.get(i).get(field)));
    }
    var removed = ((AesEncryption) api.getProvider()).pruneKeyVersions(Set.of(7));
    assertEquals(result.required("pruned"), mapper.valueToTree(removed));
    assertThrows(
        IllegalArgumentException.class,
        () -> api.decrypt((String) samples.get(1).get("before"), CONTEXT));
    for (int i = 0; i < sizes.size(); i++) {
      var out = new ByteArrayOutputStream();
      aes.decryptStream(
          new ByteArrayInputStream(result.required("streams").required(i).binaryValue()),
          out,
          CONTEXT);
      assertArrayEquals(input(sizes.get(i)), out.toByteArray());
    }
    for (int i = 0; i < invalid.size(); i++) {
      var stream = new ByteArrayInputStream(invalid.get(i));
      var sink = new ByteArrayOutputStream();
      var error =
          assertThrows(
              Encryption.EncryptionStreamError.class,
              () -> aes.decryptStream(stream, sink, CONTEXT));
      assertTrue(Encryption.isEncryptionStreamError(error));
      assertEquals(
          result.required("invalid").required(i),
          mapper.valueToTree(List.of(error.code(), error.getMessage())));
      if (i <= 5) assertEquals(0, sink.size());
    }
  }
}
