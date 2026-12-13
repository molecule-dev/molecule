using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Molecule.Core;
using Org.BouncyCastle.Crypto.Generators;
using BCryptHash = BCrypt.Net.BCrypt;

namespace Molecule.Api;

public sealed class PasswordLengthException() : Exception("bcrypt passwords must be at most 72 UTF-8 bytes.")
{
  public int StatusCode => 400;
  public string ErrorKey => "user.error.passwordTooLong";
}

public sealed class BcryptPasswords(
  Func<string?>? saltRounds = null,
  AnalyticsApi? analytics = null,
  Func<string, int, string>? hasher = null,
  Func<string, string, bool>? verifier = null) : IPasswordProvider
{
  private static readonly Regex Format = new(@"^\$2[abxy]?\$(?:0[4-9]|[12][0-9]|3[01])\$[./A-Za-z0-9]{53}\z", RegexOptions.NonBacktracking);
  private readonly Func<string?> readSaltRounds = saltRounds ?? (() => Environment.GetEnvironmentVariable("SALT_ROUNDS"));
  private readonly Func<string, int, string> hashImpl = hasher ?? ((pw, cost) => BCryptHash.HashPassword(pw, BCryptHash.GenerateSalt(cost, 'b')));
  private readonly Func<string, string, bool> verifyImpl = verifier ?? ((pw, hash) => BCryptHash.Verify(pw, hash));

  public double DefaultSaltRounds() =>
    double.TryParse(readSaltRounds(), NumberStyles.Float, CultureInfo.InvariantCulture, out var rounds) && double.IsInteger(rounds) && rounds != 0
      ? Math.Clamp(rounds, 10, 16)
      : 12;

  public Task<string> HashAsync(string password) => HashAsync(password, DefaultSaltRounds());

  public async Task<string> HashAsync(string password, double saltRounds)
  {
    if (password is null)
      throw new ArgumentException("hash() needs the password as a string, received null.");
    if (Encoding.UTF8.GetByteCount(password) > 72) throw new PasswordLengthException();
    if (!double.IsInteger(saltRounds) || saltRounds < 4 || saltRounds > 16)
      throw new ArgumentException("Explicit bcrypt cost must be an integer from 4 to 16.");
    try
    {
      return hashImpl(password, (int)saltRounds);
    }
    catch (Exception)
    {
      if (analytics is not null)
        await analytics.TrackBondFailure("password-bcrypt", "hash", new Exception("bcrypt hashing failed."));
      throw;
    }
  }

  public async Task<bool> CompareAsync(string password, string passwordHash)
  {
    if (passwordHash is null)
    {
      throw new ArgumentException(
        "compare() needs the stored hash as a string, received null. An account without a password " +
        "(an OAuth-only row) has to be handled before calling compare() — this is a wiring bug, not a wrong password.");
    }
    if (password is null) return false;
    if (!Format.IsMatch(passwordHash)) return false;
    try
    {
      return verifyImpl(password, passwordHash);
    }
    catch (Exception)
    {
      if (analytics is not null)
        await analytics.TrackBondFailure("password-bcrypt", "compare", new Exception("bcrypt verification failed."));
      throw;
    }
  }
}

public sealed class ScryptPasswords : IPasswordProvider
{
  private static readonly Regex Format = new(@"^\$scrypt\$32768\$8\$3\$([a-f0-9]{32})\$([a-f0-9]{64})\z", RegexOptions.NonBacktracking);
  private static readonly BcryptPasswords Legacy = new();
  // Bound memory use across concurrent requests. Each derivation needs roughly 32 MiB.
  private static readonly SemaphoreSlim Slots = new(Math.Clamp(Environment.ProcessorCount, 1, 4));
  private static async Task<byte[]> Derive(string password, byte[] salt)
  {
    await Slots.WaitAsync();
    var bytes = Encoding.UTF8.GetBytes(password);
    try { return SCrypt.Generate(bytes, salt, 32768, 8, 3, 32); }
    finally { CryptographicOperations.ZeroMemory(bytes); Slots.Release(); }
  }
  public async Task<string> HashAsync(string password, double saltRounds)
  {
    var salt = RandomNumberGenerator.GetBytes(16);
    var derived = await Derive(password, salt);
    return "$scrypt$32768$8$3$" + Convert.ToHexStringLower(salt) + "$" + Convert.ToHexStringLower(derived);
  }
  public async Task<bool> CompareAsync(string password, string passwordHash)
  {
    var match = Format.Match(passwordHash);
    if (!match.Success) return await Legacy.CompareAsync(password, passwordHash);
    var derived = await Derive(password, Convert.FromHexString(match.Groups[1].Value));
    return CryptographicOperations.FixedTimeEquals(derived, Convert.FromHexString(match.Groups[2].Value));
  }
}
