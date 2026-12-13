package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import dev.molecule.Encryption.EncryptionStreamError;
import java.io.*;
import java.nio.ByteBuffer;
import java.security.*;
import java.util.*;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** MOLAEAD2 authenticated streams. Only publish the output after the final record verifies. */
public final class AesEncryption extends WebCrypto implements Encryption.Streaming {
  private static final byte[] MAGIC = "MOLAEAD2".getBytes(UTF_8);
  private static final int HEADER = 54, TAG = 16;
  private final int defaultChunk;

  public AesEncryption(String key) {
    this(key, 1, Map.of(), 1048576);
  }

  public AesEncryption(String key, int version, Map<Integer, String> priorKeys, int chunkBytes) {
    super(key, version, priorKeys, null, false);
    defaultChunk = chunkBytes;
  }

  public List<Integer> pruneKeyVersions(Set<Integer> keep) {
    return prune(keep);
  }

  private static byte[] mac(byte[] key, byte[]... pieces) {
    try {
      var hmac = Mac.getInstance("HmacSHA256");
      hmac.init(new SecretKeySpec(key, "HmacSHA256"));
      for (var part : pieces) hmac.update(part);
      return hmac.doFinal();
    } catch (GeneralSecurityException error) {
      throw new IllegalStateException(error);
    }
  }

  private static byte[] keyId(byte[] key) {
    return Arrays.copyOf(
        mac(key, (Encryption.ENCRYPTED_STREAM_FORMAT + "/kid").getBytes(UTF_8)), 8);
  }

  private record Material(byte[] key, byte[] prefix) {
    static Material derive(byte[] key, byte[] salt) {
      // RFC 5869, first 40 bytes of HKDF-SHA256 output.
      byte[] info = Encryption.ENCRYPTED_STREAM_FORMAT.getBytes(UTF_8);
      var prk = mac(salt, key);
      var first = mac(prk, info, new byte[] {1});
      return new Material(first, Arrays.copyOf(mac(prk, first, info, new byte[] {2}), 8));
    }
  }

  private static boolean valid(int size) {
    return size >= 4096 && size <= 16777216;
  }

  public void encryptStream(InputStream in, OutputStream out, String context, Integer chunkBytes)
      throws IOException {
    var current = current();
    int size = chunkBytes == null ? defaultChunk : chunkBytes;
    if (!valid(size))
      throw new EncryptionStreamError(
          "internal",
          "Stream chunk size must be a whole number of bytes between 4096 and 16777216; got "
              + size
              + ".");
    var salt = new byte[32];
    RANDOM.nextBytes(salt);
    var header =
        ByteBuffer.allocate(HEADER)
            .put(MAGIC)
            .putShort((short) current.version())
            .putInt(size)
            .put(salt)
            .put(keyId(current.bytes()))
            .array();
    out.write(header);
    transform(
        in, out, header, context(context), Material.derive(current.bytes(), salt), size, true);
  }

  public void decryptStream(InputStream in, OutputStream out, String context) throws IOException {
    var header = in.readNBytes(HEADER);
    if (header.length < HEADER)
      throw new EncryptionStreamError(
          "bad-header",
          "The encrypted stream ended before its 54-byte header was complete ("
              + header.length
              + " byte(s)).");
    if (!Arrays.equals(MAGIC, Arrays.copyOf(header, 8)))
      throw new EncryptionStreamError(
          "bad-header",
          "This is not an encrypted stream (its header does not start with MOLAEAD2).");
    var bytes = ByteBuffer.wrap(header);
    int version = Short.toUnsignedInt(bytes.getShort(8));
    int size = bytes.getInt(10);
    if (!valid(size))
      throw new EncryptionStreamError(
          "bad-header",
          "The encrypted stream's header names an invalid chunk size ("
              + Integer.toUnsignedLong(size)
              + " bytes).");
    var key = lookup(version);
    if (key == null) throw new EncryptionStreamError("unknown-key-version", missing(version));
    if (!MessageDigest.isEqual(Arrays.copyOfRange(header, 46, 54), keyId(key)))
      throw new EncryptionStreamError(
          "unknown-key",
          "The encrypted stream was written under a different key for key version "
              + version
              + " than the one configured (key id mismatch). Check the encryption key configuration.");
    transform(
        in,
        out,
        header,
        context(context),
        Material.derive(key, Arrays.copyOfRange(header, 14, 46)),
        size + TAG,
        false);
  }

  private static void transform(
      InputStream in,
      OutputStream out,
      byte[] header,
      byte[] context,
      Material material,
      int size,
      boolean encrypt)
      throws IOException {
    var aad = ByteBuffer.allocate(HEADER + context.length + 5).put(header).put(context);
    var nonce = ByteBuffer.allocate(12).put(material.prefix());
    for (long counter = 0; ; counter++) {
      var block = in.readNBytes(size);
      boolean last = block.length < size;
      if (!encrypt && block.length < TAG)
        throw new EncryptionStreamError(
            "truncated",
            "The encrypted stream was truncated: it ended after "
                + counter
                + " chunk(s) without its final chunk.");
      if (counter > 0xffffffffL)
        throw new EncryptionStreamError(
            "overflow",
            encrypt
                ? "The stream is too long to encrypt: it would need more than 2^32 chunks. Use a larger chunk size."
                : "The encrypted stream has more than 2^32 chunks.");
      nonce.putInt(8, (int) counter);
      aad.putInt(aad.capacity() - 5, (int) counter).put(aad.capacity() - 1, (byte) (last ? 1 : 0));
      try {
        out.write(crypt(encrypt, material.key(), nonce.array(), aad.array(), block));
      } catch (SecurityException failure) {
        var error =
            new EncryptionStreamError(
                "auth",
                "Chunk "
                    + counter
                    + " of the encrypted stream failed authentication: the data or header was altered, chunks were reordered or cut, or the context does not match.");
        error.initCause(failure);
        throw error;
      }
      if (last) return;
    }
  }
}
