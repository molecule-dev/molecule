using System.Globalization;

namespace Molecule.Core;

public interface IPasswordProvider
{
  Task<string> HashAsync(string password, double saltRounds);
  Task<bool> CompareAsync(string password, string passwordHash);
}
public sealed class Passwords
{
  private readonly Bonds bonds;
  private readonly Func<string?> saltRounds;
  public Passwords(Bonds bonds, Func<string?>? saltRounds = null)
  {
    this.bonds = bonds;
    this.saltRounds = saltRounds ?? (() => Environment.GetEnvironmentVariable("SALT_ROUNDS"));
    bonds.ExpectBond("password");
  }
  public void SetProvider(IPasswordProvider provider) => bonds.Bond("password", provider);
  public IPasswordProvider GetProvider() => bonds.Require<IPasswordProvider>("password");
  public bool HasProvider() => bonds.IsBonded("password");
  private double Rounds() => double.TryParse(saltRounds(), NumberStyles.Float, CultureInfo.InvariantCulture, out var value) && double.IsInteger(value) && value != 0 ? Math.Clamp(value, 10, 16) : 12;
  public Task<string> HashAsync(string password, double? rounds = null) => GetProvider().HashAsync(password, rounds ?? Rounds());
  public Task<bool> CompareAsync(string password, string passwordHash) => GetProvider().CompareAsync(password, passwordHash);
}
