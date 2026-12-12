using System.Text.Json;
using Molecule.Api;
using Molecule.Core;
namespace Molecule.Tests;

public sealed class PasswordTests
{
  [Fact]
  public async Task PublishedPasswordFormats()
  {
    var password = string.Concat(Enumerable.Repeat("🧊", 18));
    var bcrypt = new BcryptPasswords();
    var scrypt = new ScryptPasswords();
    var bc = await bcrypt.HashAsync(password, 4);
    var sc = await scrypt.HashAsync(password, 12);
    Assert.StartsWith("$2b$04$", bc);
    var expected = JsonSerializer.Deserialize<JsonElement>(await Published.Run("passwords.mjs", JsonSerializer.Serialize(new { password, bc, sc })));
    var npmBcrypt = expected.GetProperty("bc").GetString()!;
    var npmScrypt = expected.GetProperty("sc").GetString()!;
    foreach (var (provider, hash) in new (IPasswordProvider, string)[] { (bcrypt, npmBcrypt), (scrypt, npmScrypt), (scrypt, npmBcrypt) })
    {
      Assert.True(await provider.CompareAsync(password, hash));
      Assert.False(await provider.CompareAsync("wrong", hash));
      Assert.False(await provider.CompareAsync(password, "invalid"));
    }
    var errors = expected.GetProperty("failures");
    Assert.Equal(errors[0].GetString(), (await Assert.ThrowsAsync<PasswordLengthException>(() => bcrypt.HashAsync(password + "🧊", 4))).Message);
    int index = 1;
    foreach (var cost in new[] { 3, 17, 4.2 }) Assert.Equal(errors[index++].GetString(), (await Assert.ThrowsAsync<ArgumentException>(() => bcrypt.HashAsync(password, cost))).Message);
  }
}
