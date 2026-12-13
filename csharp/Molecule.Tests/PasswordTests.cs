using System.Text.Json;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class PasswordTests
{
  private sealed class RecordingAnalytics : IAnalytics
  {
    public List<AnalyticsEvent> Events { get; } = [];
    public Task Identify(AnalyticsUser user) => Task.CompletedTask;
    public Task Track(AnalyticsEvent item) { Events.Add(item); return Task.CompletedTask; }
    public Task Page(AnalyticsPage page) => Task.CompletedTask;
  }

  private sealed class RecordingPasswordProvider : IPasswordProvider
  {
    public double LastRounds { get; private set; }
    public Task<string> HashAsync(string password, double saltRounds) { LastRounds = saltRounds; return Task.FromResult($"cost:{saltRounds}"); }
    public Task<bool> CompareAsync(string password, string passwordHash) => Task.FromResult(false);
  }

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
    var lengthError = await Assert.ThrowsAsync<PasswordLengthException>(() => bcrypt.HashAsync(password + "🧊", 4));
    Assert.Equal(errors[0].GetString(), lengthError.Message);
    var lengthMeta = expected.GetProperty("lengthMeta");
    Assert.Equal(lengthMeta.GetProperty("statusCode").GetInt32(), lengthError.StatusCode);
    Assert.Equal(lengthMeta.GetProperty("errorKey").GetString(), lengthError.ErrorKey);

    int index = 1;
    foreach (var cost in new[] { 3, 17, 4.2 }) Assert.Equal(errors[index++].GetString(), (await Assert.ThrowsAsync<ArgumentException>(() => bcrypt.HashAsync(password, cost))).Message);

    // Null argument parity
    Assert.Equal(expected.GetProperty("nullHashError").GetString(), (await Assert.ThrowsAsync<ArgumentException>(() => bcrypt.HashAsync(null!, 4))).Message);
    Assert.Equal(expected.GetProperty("nullStoredHashError").GetString(), (await Assert.ThrowsAsync<ArgumentException>(() => bcrypt.CompareAsync(password, null!))).Message);
    Assert.Equal(expected.GetProperty("nullPasswordCompare").GetBoolean(), await bcrypt.CompareAsync(null!, npmBcrypt));

    // Empty password, $2a$/$2y$/$2$/$2x$/high-cost acceptance, and legacy >72-byte compare
    var jsEmptyHash = expected.GetProperty("emptyHash").GetString()!;
    Assert.Equal(expected.GetProperty("emptyMatch").GetBoolean(), await bcrypt.CompareAsync("", jsEmptyHash));
    Assert.Equal(expected.GetProperty("emptyMismatch").GetBoolean(), await bcrypt.CompareAsync("x", jsEmptyHash));
    var csEmptyHash = await bcrypt.HashAsync("", 4);
    Assert.True(await bcrypt.CompareAsync("", csEmptyHash));

    var variantMatches = expected.GetProperty("variantMatches");
    Assert.Equal(variantMatches.GetProperty("a").GetBoolean(), await bcrypt.CompareAsync(password, "$2a$" + npmBcrypt[4..]));
    Assert.Equal(variantMatches.GetProperty("y").GetBoolean(), await bcrypt.CompareAsync(password, "$2y$" + npmBcrypt[4..]));

    // Legacy $2$, $2x$, and cost 17-31 hashes are accepted by CompareAsync (not rejected by Format regex)
    string? seenLegacyHash = null;
    var legacyInspector = new BcryptPasswords(verifier: (_, h) => { seenLegacyHash = h; return true; });
    var suffix53 = npmBcrypt[7..];
    foreach (var legacyHash in new[] { "$2$04$" + suffix53, "$2x$04$" + suffix53, "$2b$17$" + suffix53, "$2b$31$" + suffix53 })
    {
      seenLegacyHash = null;
      Assert.True(await legacyInspector.CompareAsync("pw", legacyHash));
      Assert.Equal(legacyHash, seenLegacyHash);
    }

    // Legacy >72-byte CompareAsync succeeds
    var legacyLongHash = expected.GetProperty("legacyLongHash").GetString()!;
    Assert.Equal(expected.GetProperty("legacyLongCompare").GetBoolean(), await bcrypt.CompareAsync(new string('a', 80), legacyLongHash));

    // SALT_ROUNDS clamping parity in both Passwords facade and BcryptPasswords default
    var envCosts = expected.GetProperty("envCostResults");
    var envCases = new (string Label, string? Raw, int Expected)[]
    {
      ("unset", null, envCosts.GetProperty("unset").GetInt32()),
      ("zero", "0", envCosts.GetProperty("zero").GetInt32()),
      ("fractional", "10.5", envCosts.GetProperty("fractional").GetInt32()),
      ("low", "4", envCosts.GetProperty("low").GetInt32()),
      ("valid", "10", envCosts.GetProperty("valid").GetInt32()),
      ("high", "32", 16),
    };
    foreach (var (_, raw, expCost) in envCases)
    {
      var recorder = new RecordingPasswordProvider();
      var facade = new Passwords(new Bonds([]), () => raw);
      facade.SetProvider(recorder);
      await facade.HashAsync("pw");
      Assert.Equal(expCost, recorder.LastRounds);
      Assert.Equal(expCost, new BcryptPasswords(() => raw).DefaultSaltRounds());
    }
    var defaultHash = await new BcryptPasswords(() => "10").HashAsync("clamp-check");
    Assert.StartsWith("$2b$10$", defaultHash);

    // Telemetry on hash and compare backend failure
    var analyticsBonds = new Bonds([]);
    var analyticsSink = new RecordingAnalytics();
    analyticsBonds.Bond("analytics", analyticsSink);
    var analyticsApi = new AnalyticsApi(analyticsBonds);
    var failing = new BcryptPasswords(
      analytics: analyticsApi,
      hasher: (_, _) => throw new InvalidOperationException("boom-hash"),
      verifier: (_, _) => throw new InvalidOperationException("boom-compare"));
    await Assert.ThrowsAsync<InvalidOperationException>(() => failing.HashAsync("pw", 4));
    await Assert.ThrowsAsync<InvalidOperationException>(() => failing.CompareAsync("pw", npmBcrypt));
    Assert.Equal(2, analyticsSink.Events.Count);
    Assert.Equal("bond.failure", analyticsSink.Events[0].Name);
    Assert.Equal("password-bcrypt", analyticsSink.Events[0].Properties!["bond"]);
    Assert.Equal("hash", analyticsSink.Events[0].Properties!["operation"]);
    Assert.Equal("bcrypt hashing failed.", analyticsSink.Events[0].Properties!["message"]);
    Assert.Equal("bond.failure", analyticsSink.Events[1].Name);
    Assert.Equal("password-bcrypt", analyticsSink.Events[1].Properties!["bond"]);
    Assert.Equal("compare", analyticsSink.Events[1].Properties!["operation"]);
    Assert.Equal("bcrypt verification failed.", analyticsSink.Events[1].Properties!["message"]);
  }
}
