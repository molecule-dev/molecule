package dev.molecule;

import com.google.zxing.*;
import com.google.zxing.qrcode.*;
import com.google.zxing.qrcode.decoder.*;
import dev.molecule.TwoFactor.*;
import dev.molecule.TwoFactor.Result;
import java.io.*;
import java.net.URLEncoder;
import java.nio.*;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.time.Clock;
import java.util.*;
import javax.crypto.*;
import javax.crypto.spec.SecretKeySpec;

public final class Totp implements TwoFactor.Provider {
  private static final String ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  private static final SecureRandom RANDOM = new SecureRandom();
  private final Clock clock;

  public Totp() {
    this(Clock.systemUTC());
  }

  public Totp(Clock clock) {
    this.clock = clock;
  }

  public String generateSecret() {
    var secret = new StringBuilder(32);
    for (int i = 0; i < 32; i++) secret.append(ALPHABET.charAt(RANDOM.nextInt(32)));
    return secret.toString();
  }

  private static String escape(String text) {
    return URLEncoder.encode(text, StandardCharsets.UTF_8)
        .replace("+", "%20")
        .replace("%7E", "~")
        .replace("%21", "!")
        .replace("%27", "'")
        .replace("%28", "(")
        .replace("%29", ")");
  }

  public Urls getUrls(UrlParams input) throws IOException {
    var issuer = escape(input.service());
    String url =
        "otpauth://totp/"
            + ((issuer.isEmpty() ? "" : issuer + ":") + escape(input.username()))
                .replace("%3A", ":")
            + "?secret="
            + escape(input.secret())
            + (issuer.isEmpty() ? "" : "&issuer=" + issuer);
    try {
      var matrix =
          new QRCodeWriter()
              .encode(
                  url,
                  BarcodeFormat.QR_CODE,
                  0,
                  0,
                  Map.of(
                      EncodeHintType.MARGIN,
                      4,
                      EncodeHintType.ERROR_CORRECTION,
                      ErrorCorrectionLevel.M));
      int width = matrix.getWidth() * 4;
      var image =
          new java.awt.image.BufferedImage(width, width, java.awt.image.BufferedImage.TYPE_INT_RGB);
      for (int y = 0; y < width; y++)
        for (int x = 0; x < width; x++) image.setRGB(x, y, matrix.get(x / 4, y / 4) ? 0 : 0xffffff);
      var out = new ByteArrayOutputStream();
      if (!javax.imageio.ImageIO.write(image, "PNG", out))
        throw new IOException("Missing PNG encoder");
      return new Urls(
          url, "data:image/png;base64," + Base64.getEncoder().encodeToString(out.toByteArray()));
    } catch (WriterException e) {
      throw new IOException(e);
    }
  }

  private static IllegalArgumentException corrupt(String detail) {
    return new IllegalArgumentException(
        "Stored 2FA secret " + detail + " — the record is corrupted; re-run setup.");
  }

  private static byte[] decode(String secret) {
    if (secret == null || secret.isEmpty()) throw corrupt("is missing");
    String text = secret.replaceFirst("=+$", "").toUpperCase(Locale.ROOT);
    if (text.length() > 103) throw corrupt("exceeds the maximum supported length");
    if (Set.of(1, 3, 6).contains(text.length() % 8)) throw corrupt("is not valid base32");
    var result = new ByteArrayOutputStream();
    int bits = 0, pending = 0;
    for (int i = 0; i < text.length(); i++) {
      int index = ALPHABET.indexOf(text.charAt(i));
      if (index < 0) throw corrupt("is not valid base32");
      pending = pending << 5 | index;
      bits += 5;
      if (bits >= 8) {
        bits -= 8;
        result.write(pending >>> bits);
      }
    }
    if ((pending & ((1 << bits) - 1)) != 0) throw corrupt("is not valid base32");
    if (result.size() < 10) throw corrupt("is too short (minimum 10 bytes / 16 base32 characters)");
    return result.toByteArray();
  }

  public Result verify(VerifyParams input) throws IOException {
    String token = input.token() == null ? "" : input.token().replaceAll("(?U)[\\s\\uFEFF]+", "");
    if (!token.matches("[0-9]{6}")) return new Result(false, null, "format");
    var tolerance = input.epochTolerance() == null ? List.of(60, 30) : input.epochTolerance();
    if (tolerance.size() != 2 || tolerance.stream().anyMatch(t -> t < 0 || t > 2970))
      throw new IllegalArgumentException("Invalid TOTP epoch tolerance");
    long epoch = clock.instant().getEpochSecond();
    long first = Math.floorDiv(epoch - tolerance.get(0), 30),
        last = Math.floorDiv(epoch + tolerance.get(1), 30);
    var key = decode(input.secret());
    try {
      var mac = Mac.getInstance("HmacSHA1");
      mac.init(new SecretKeySpec(key, "HmacSHA1"));
      byte[] expected = token.getBytes(StandardCharsets.US_ASCII);
      boolean replay = false;
      Long accepted = null;
      for (long step = first; step <= last; step++) {
        var hash = mac.doFinal(ByteBuffer.allocate(Long.BYTES).putLong(step).array());
        int code =
            (ByteBuffer.wrap(hash).getInt(hash[hash.length - 1] & 15) & Integer.MAX_VALUE)
                % 1000000;
        if (MessageDigest.isEqual(
            expected,
            String.format(Locale.ROOT, "%06d", code).getBytes(StandardCharsets.US_ASCII))) {
          if (input.afterTimeStep() != null && input.afterTimeStep() >= step) replay = true;
          else if (accepted == null) accepted = step;
        }
      }
      return new Result(accepted != null, accepted, accepted == null && replay ? "replay" : null);
    } catch (GeneralSecurityException e) {
      throw new IOException(e);
    } finally {
      Arrays.fill(key, (byte) 0);
    }
  }
}
