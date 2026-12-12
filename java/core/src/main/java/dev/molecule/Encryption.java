package dev.molecule;

import java.io.*;
import java.util.Set;

public final class Encryption extends RequiredBond<Encryption.Provider> {
  public static final String ENCRYPTED_STREAM_FORMAT = "mol-aead-chunked-v2";
  public static final String ENCRYPTION_STREAM_ERROR_NAME = "EncryptionStreamError";

  public static final class EncryptionStreamError extends IOException {
    @Serial private static final long serialVersionUID = 1L;
    private final String code;

    public EncryptionStreamError(String code, String message) {
      super(message);
      this.code = code;
    }

    public String code() {
      return code;
    }
  }

  public static boolean isEncryptionStreamError(Object error) {
    return error instanceof EncryptionStreamError e
        && Set.of(
                "bad-header",
                "unknown-key-version",
                "unknown-key",
                "auth",
                "truncated",
                "overflow",
                "internal")
            .contains(e.code());
  }

  public interface Provider {
    String encrypt(String plaintext, String context);

    String decrypt(String ciphertext, String context);

    String hash(String data);

    boolean verify(String data, String hashed);

    void rotateKey(String oldKey, String newKey);
  }

  public interface Streaming extends Provider {
    void encryptStream(InputStream in, OutputStream out, String context, Integer chunkBytes)
        throws IOException;

    void decryptStream(InputStream in, OutputStream out, String context) throws IOException;
  }

  public static boolean hasStreamEncryption(Provider provider) {
    return provider instanceof Streaming;
  }

  public Encryption(BondRegistry registry) {
    super(
        registry,
        "encryption",
        Provider.class,
        "Encryption provider not configured. Bond one first using bond('encryption', provider).",
        true);
  }

  public String encrypt(String plaintext, String context) {
    return getProvider().encrypt(plaintext, context);
  }

  public String decrypt(String ciphertext, String context) {
    return getProvider().decrypt(ciphertext, context);
  }

  public String hash(String data) {
    return getProvider().hash(data);
  }

  public boolean verify(String data, String hashed) {
    return getProvider().verify(data, hashed);
  }

  public void rotateKey(String oldKey, String newKey) {
    getProvider().rotateKey(oldKey, newKey);
  }
}
