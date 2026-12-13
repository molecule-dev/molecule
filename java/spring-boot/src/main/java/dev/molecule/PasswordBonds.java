package dev.molecule;

import java.nio.charset.StandardCharsets;
import java.security.*;
import java.util.HexFormat;
import java.util.regex.Pattern;
import org.bouncycastle.crypto.generators.SCrypt;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;

/** Matches the password formats emitted by the published scrypt and bcrypt bonds. */
public final class PasswordBonds implements PasswordEncoder, Passwords.Provider {
  private static final Pattern SCRYPT =
      Pattern.compile("^\\$scrypt\\$32768\\$8\\$3\\$([a-f0-9]{32})\\$([a-f0-9]{64})$");
  private static final Pattern BCRYPT =
      Pattern.compile("^\\$2[abxy]\\$(?:0[4-9]|[12][0-9]|3[01])\\$[./A-Za-z0-9]{53}$");

  public static final class PasswordTooLongException extends IllegalArgumentException {
    @java.io.Serial private static final long serialVersionUID = 1L;
    public final int statusCode = 400;
    public final String errorKey = "user.error.passwordTooLong";

    PasswordTooLongException() {
      super("bcrypt passwords must be at most 72 UTF-8 bytes.");
    }
  }

  private static final HexFormat HEX = HexFormat.of();
  private static final SecureRandom RANDOM = new SecureRandom();
  private final boolean scrypt;
  private final int cost;

  public PasswordBonds(String name, String saltRounds) {
    scrypt =
        switch (name) {
          case "scrypt" -> true;
          case "bcrypt" -> false;
          default -> throw new IllegalArgumentException("Unknown password provider");
        };
    int rounds;
    try {
      rounds = Integer.parseInt(saltRounds);
    } catch (NumberFormatException e) {
      rounds = 12;
    }
    cost = rounds == 0 ? 12 : Math.clamp(rounds, 10, 16);
  }

  private static byte[] derive(String password, byte[] salt) {
    return SCrypt.generate(password.getBytes(StandardCharsets.UTF_8), salt, 32768, 8, 3, 32);
  }

  @Override
  public String hash(String password, int rounds) {
    if (scrypt) {
      byte[] salt = new byte[16];
      RANDOM.nextBytes(salt);
      return "$scrypt$32768$8$3$"
          + HEX.formatHex(salt)
          + "$"
          + HEX.formatHex(derive(password, salt));
    }
    if (password == null)
      throw new IllegalArgumentException("hash() needs the password as a string, received null.");
    if (password.getBytes(StandardCharsets.UTF_8).length > 72) throw new PasswordTooLongException();
    if (rounds < 4 || rounds > 16)
      throw new IllegalArgumentException("Explicit bcrypt cost must be an integer from 4 to 16.");
    return new BCryptPasswordEncoder(BCryptPasswordEncoder.BCryptVersion.$2B, rounds)
        .encode(password);
  }

  @Override
  public boolean compare(String password, String hash) {
    if (hash == null && !scrypt)
      throw new IllegalArgumentException(
          "compare() needs the stored hash as a string, received null. An account without a password (an OAuth-only row) has to be handled before calling compare() — this is a wiring bug, not a wrong password.");
    if (password == null || hash == null) return false;
    var match = SCRYPT.matcher(hash);
    if (scrypt && match.matches())
      return MessageDigest.isEqual(
          HEX.parseHex(match.group(2)), derive(password, HEX.parseHex(match.group(1))));
    return BCRYPT.matcher(hash).matches() && new BCryptPasswordEncoder().matches(password, hash);
  }

  @Override
  public String encode(CharSequence password) {
    return hash(password.toString(), cost);
  }

  @Override
  public boolean matches(CharSequence password, String hash) {
    return compare(password == null ? null : password.toString(), hash);
  }

  public boolean acceptsLength(String value) {
    return scrypt || value.getBytes(StandardCharsets.UTF_8).length <= 72;
  }
}
