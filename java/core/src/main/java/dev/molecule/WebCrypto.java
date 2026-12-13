package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import java.security.*;
import java.util.*;
import java.util.regex.Pattern;
import javax.crypto.*;
import javax.crypto.spec.*;

/** AES-GCM wire format shared by the Web Crypto and Node AES bonds. */
public sealed class WebCrypto implements Encryption.Provider permits AesEncryption {
  static final SecureRandom RANDOM = new SecureRandom();
  private static final HexFormat HEX = HexFormat.of();
  private static final Pattern CIPHERTEXT =
      Pattern.compile("v([0-9]+):([a-fA-F0-9]{24}):([a-fA-F0-9]{32}):([a-fA-F0-9]*)");
  private final Map<Integer, byte[]> keys = new LinkedHashMap<>();
  private final boolean web;
  private int version;

  public WebCrypto(String key) {
    this(key, 1, Map.of(), null);
  }

  public WebCrypto(String key, int version, Map<Integer, String> priorKeys, String algorithm) {
    this(key, version, priorKeys, algorithm, true);
  }

  WebCrypto(
      String key, int version, Map<Integer, String> priorKeys, String algorithm, boolean web) {
    this.web = web;
    if (web && algorithm != null && !"aes-256-gcm".equals(algorithm))
      throw new IllegalArgumentException("The Web Crypto encryption bond supports AES-256-GCM.");
    if (web) validate(version, false);
    var current = decode(key, "key");
    if (!web) validate(version, false);
    this.version = version;
    priorKeys.forEach(
        (v, k) -> {
          if (web) {
            validate(v, true);
            if (v == version) throw new IllegalArgumentException("Duplicate AES key version.");
            keys.put(v, decode(k, "priorKeys[v" + v + "]"));
          } else {
            var bytes = decode(k, "priorKeys[v" + v + "]");
            validate(v, true);
            if (v == version)
              throw new IllegalArgumentException(
                  "priorKeys[v"
                      + v
                      + "] names the current keyVersion; prior versions must differ.");
            keys.put(v, bytes);
          }
        });
    keys.put(version, current);
  }

  private byte[] decode(String key, String label) {
    if (!key.matches("[a-fA-F0-9]{64}"))
      throw new IllegalArgumentException(
          web
              ? "AES-256-GCM requires a 64-digit hexadecimal key."
              : "Invalid AES "
                  + label
                  + ": expected exactly 64 hex characters (a 256-bit key); got "
                  + key.length()
                  + " character(s). Generate one with \u0060openssl rand -hex 32\u0060.");
    return HEX.parseHex(key);
  }

  private void validate(int v, boolean prior) {
    if (v < 0 || v > 65535)
      throw new IllegalArgumentException(
          web
              ? "AES key version must be an integer from 0 to 65535."
              : (prior ? "priorKeys versions must be integers" : "keyVersion must be an integer")
                  + " from 0 to 65535 (got "
                  + v
                  + ").");
  }

  record Key(int version, byte[] bytes) {}

  synchronized Key current() {
    return new Key(version, keys.get(version));
  }

  synchronized byte[] lookup(int v) {
    return keys.get(v);
  }

  synchronized List<Integer> prune(Set<Integer> keep) {
    var removed = keys.keySet().stream().filter(v -> v != version && !keep.contains(v)).toList();
    removed.forEach(keys::remove);
    return removed;
  }

  static String missing(int v) {
    return "No encryption key available for key version "
        + v
        + "; seed it via priorKeys or do not prune it before re-encrypting its ciphertext";
  }

  static byte[] crypt(boolean encrypt, byte[] key, byte[] iv, byte[] aad, byte[] input) {
    try {
      var cipher = Cipher.getInstance("AES/GCM/NoPadding");
      cipher.init(
          encrypt ? Cipher.ENCRYPT_MODE : Cipher.DECRYPT_MODE,
          new SecretKeySpec(key, "AES"),
          new GCMParameterSpec(128, iv));
      cipher.updateAAD(aad);
      return cipher.doFinal(input);
    } catch (AEADBadTagException invalid) {
      throw new SecurityException("Unsupported state or unable to authenticate data", invalid);
    } catch (GeneralSecurityException failure) {
      throw new IllegalStateException(failure);
    }
  }

  static byte[] context(String value) {
    return Objects.requireNonNullElse(value, "").getBytes(UTF_8);
  }

  public String encrypt(String plaintext, String context) {
    var key = current();
    var iv = new byte[12];
    RANDOM.nextBytes(iv);
    var sealed = crypt(true, key.bytes(), iv, context(context), plaintext.getBytes(UTF_8));
    int tag = sealed.length - 16;
    return "v"
        + key.version()
        + ":"
        + HEX.formatHex(iv)
        + ":"
        + HEX.formatHex(sealed, tag, sealed.length)
        + ":"
        + HEX.formatHex(sealed, 0, tag);
  }

  public String decrypt(String ciphertext, String context) {
    if (ciphertext == null)
      throw new IllegalArgumentException(
          web ? "Invalid AES ciphertext format." : "Invalid ciphertext format");
    if (!web) {
      String[] parts = ciphertext.split(":", -1);
      if (parts.length != 4) throw new IllegalArgumentException("Invalid ciphertext format");
      if (!parts[0].matches("v[0-9]+"))
        throw new IllegalArgumentException(
            "Invalid ciphertext format: missing or malformed key version prefix");
    }
    var match = CIPHERTEXT.matcher(ciphertext);
    if (!match.matches() || match.group(4).length() % 2 != 0)
      throw new IllegalArgumentException(
          web ? "Invalid AES ciphertext format." : "Invalid ciphertext format");
    int v;
    try {
      v = Integer.parseInt(match.group(1));
    } catch (NumberFormatException overflow) {
      v = -1;
    }
    var key = v >= 0 ? lookup(v) : null;
    if (key == null)
      throw new IllegalArgumentException(
          web
              ? "The ciphertext key version is unavailable."
              : v >= 0
                  ? missing(v)
                  : "No encryption key available for key version "
                      + match.group(1)
                      + "; seed it via priorKeys or do not prune it before re-encrypting its ciphertext");
    try {
      return new String(
          crypt(
              false,
              key,
              HEX.parseHex(match.group(2)),
              context(context),
              HEX.parseHex(match.group(4) + match.group(3))),
          UTF_8);
    } catch (SecurityException badTag) {
      if (web)
        throw new SecurityException(
            "The operation failed for an operation-specific reason", badTag);
      throw badTag;
    }
  }

  public String hash(String data) {
    try {
      return HEX.formatHex(MessageDigest.getInstance("SHA-256").digest(data.getBytes(UTF_8)));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  public boolean verify(String data, String expected) {
    return expected.matches("[a-f0-9]{64}")
        && MessageDigest.isEqual(hash(data).getBytes(UTF_8), expected.getBytes(UTF_8));
  }

  public synchronized void rotateKey(String oldKey, String newKey) {
    var nextKey = web ? null : decode(newKey, "newKey");
    if (!web && (oldKey == null || !oldKey.matches("[a-fA-F0-9]{64}"))
        || oldKey == null
        || !MessageDigest.isEqual(keys.get(version), decode(oldKey, "oldKey")))
      throw new IllegalArgumentException(
          web
              ? "Old key does not match the current key."
              : "Old key does not match the current encryption key");
    int next = Collections.max(keys.keySet()) + 1;
    if (!web && next > 65535)
      throw new IllegalArgumentException(
          "rotateKey: no key version left below 65536; prune old versions first.");
    validate(next, false);
    keys.put(next, web ? decode(newKey, "newKey") : nextKey);
    version = next;
  }
}
