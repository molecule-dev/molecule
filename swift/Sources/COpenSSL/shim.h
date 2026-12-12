#include <openssl/evp.h>
#include <openssl/rand.h>

// Layout is a fresh 96-bit nonce, ciphertext of the same length, then a 128-bit tag.
// Authenticate the logical key so copying one entry over another cannot substitute it.
static inline int molecule_crypt(int seal, const unsigned char *key,
                                 const unsigned char *aad, int aad_length,
                                 const unsigned char *input, int length,
                                 unsigned char *output) {
  EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
  if (!ctx) return 0;
  int written = 0, final = 0;
  const unsigned char *nonce = seal ? output : input;
  unsigned char *destination = seal ? output + 12 : output;
  int ok = (!seal || RAND_bytes(output, 12) == 1) &&
           EVP_CipherInit_ex(ctx, EVP_aes_256_gcm(), NULL, key, nonce, seal) == 1 &&
           EVP_CipherUpdate(ctx, NULL, &written, aad, aad_length) == 1 &&
           EVP_CipherUpdate(ctx, destination, &written, seal ? input : input + 12, length) == 1 &&
           (seal || EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, 16, (void *)(input + 12 + length)) == 1) &&
           EVP_CipherFinal_ex(ctx, destination + written, &final) == 1 &&
           written + final == length &&
           (!seal || EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_GET_TAG, 16, output + 12 + length) == 1);
  EVP_CIPHER_CTX_free(ctx);
  return ok;
}
