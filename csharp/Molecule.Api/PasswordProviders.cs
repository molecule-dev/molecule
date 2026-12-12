using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Molecule.Core;
using Org.BouncyCastle.Crypto.Generators;
using BCryptHash = BCrypt.Net.BCrypt;

namespace Molecule.Api;

public sealed class PasswordLengthException() : Exception("bcrypt passwords must be at most 72 UTF-8 bytes.");

public sealed class BcryptPasswords : IPasswordProvider
{
  private static readonly Regex Format = new(@"^\$2[aby]\$(?:0[4-9]|1[0-6])\$[./A-Za-z0-9]{53}\z", RegexOptions.NonBacktracking);
  public Task<string> HashAsync(string password, double saltRounds)
  {
    if (Encoding.UTF8.GetByteCount(password) > 72) throw new PasswordLengthException();
    if (!double.IsInteger(saltRounds) || saltRounds < 4 || saltRounds > 16)
      throw new ArgumentException("Explicit bcrypt cost must be an integer from 4 to 16.");
    return Task.FromResult(BCryptHash.HashPassword(password, BCryptHash.GenerateSalt((int)saltRounds, 'b')));
  }
  public Task<bool> CompareAsync(string password, string passwordHash) =>
    Task.FromResult(Format.IsMatch(passwordHash) && BCryptHash.Verify(password, passwordHash));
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
