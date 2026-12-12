using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Net.Http.Headers;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class JwtTests
{
  private sealed class Host : IWebHostEnvironment
  {
    public string EnvironmentName { get; set; } = "Production";
    public string ApplicationName { get; set; } = "test";
    public string ContentRootPath { get; set; } = "";
    public string WebRootPath { get; set; } = "";
    public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    public IFileProvider WebRootFileProvider { get; set; } = new NullFileProvider();
  }
  [Fact]
  public async Task PersistedDevelopmentKeysSurviveConcurrentRestarts()
  {
    var root = Directory.CreateTempSubdirectory("mol-keys-");
    try
    {
      var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["JWT_KEYS_DIR"] = root.FullName }).Build();
      Assert.Throws<InvalidOperationException>(() => new RsaSessionTokens(config, new Host(), TimeProvider.System));
      Assert.Empty(root.EnumerateFileSystemInfos());
      var host = new Host { EnvironmentName = "Development" };
      var claims = new SessionClaims(Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
      var now = DateTimeOffset.UtcNow;
      var tokens = await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => Task.Run(() =>
      {
        using var instance = new RsaSessionTokens(config, host, TimeProvider.System);
        return instance.Sign(claims, now, now.AddDays(7));
      })));
      var folder = Path.Combine(root.FullName, "development");
      Assert.Equal(2, Directory.GetFiles(folder).Length);
      if (!OperatingSystem.IsWindows()) Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(Path.Combine(folder, "jwt_private_key.pem")));
      var signed = await Published.Run("jwt-disk.mjs", JsonSerializer.Serialize(new { root = root.FullName, tokens, claims }, JsonSerializerOptions.Web));
      using var restarted = new RsaSessionTokens(config, host, TimeProvider.System);
      foreach (var token in tokens.Append(signed)) Assert.Equal(claims, await restarted.VerifyAsync(token));
    }
    finally { root.Delete(true); }
  }

  [Fact]
  public async Task PublishedRsaSessionInteroperability()
  {
    using var rsa = RSA.Create(2048);
    var key = rsa.ExportPkcs8PrivateKeyPem();
    var claims = new SessionClaims(Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
    var now = DateTimeOffset.UtcNow;
    string[] algorithms = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512"];
    RsaSessionTokens Create(string algorithm) => new(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["JWT_PRIVATE_KEY"] = key, ["JWT_ALGORITHM"] = algorithm }).Build(), new Host(), TimeProvider.System);
    var items = algorithms.Select(algorithm =>
    {
      using var signer = Create(algorithm);
      return new { algorithm, claims, token = signer.Sign(claims, now, now.AddDays(7)) };
    }).ToArray();
    var reference = await Published.Run("jwt.mjs", JsonSerializer.Serialize(new { key, items }, JsonSerializerOptions.Web));
    var results = JsonSerializer.Deserialize<Dictionary<string, string>[]>(reference)!;
    Assert.Equal(algorithms.Length, results.Length);
    for (int i = 0; i < results.Length; i++)
    {
      using var verifier = Create(algorithms[i]);
      var sample = results[i];
      Assert.Equal(claims, await verifier.VerifyAsync(sample["signed"]));
      foreach (var invalid in new[] { "expired", "early", "different" }) Assert.Null(await verifier.VerifyAsync(sample[invalid]));
      var segments = sample["signed"].Split('.');
      segments[2] = (segments[2][0] == 'a' ? 'b' : 'a') + segments[2][1..];
      Assert.Null(await verifier.VerifyAsync(string.Join('.', segments)));
    }
  }

  [Fact]
  public async Task ProductionCookieAndOriginPolicies()
  {
    using var rsa = RSA.Create(2048);
    var file = Path.Combine(Path.GetTempPath(), $"{Guid.NewGuid()}.db");
    try
    {
      await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Production")
        .UseSetting("JWT_PRIVATE_KEY", rsa.ExportPkcs8PrivateKeyPem()).UseSetting("JWT_PUBLIC_KEY", rsa.ExportSubjectPublicKeyInfoPem())
        .UseSetting("APP_ORIGIN", "https://app.example.test/path").UseSetting("MOL_CROSS_SITE_COOKIES", "1")
        .UseSetting("ConnectionStrings:Database", $"Data Source={file};Pooling=False"));
      using var client = application.CreateClient(new() { BaseAddress = new Uri("https://localhost") });
      client.DefaultRequestHeaders.Add("Origin", "https://app.example.test");
      var response = await client.PostAsJsonAsync("/api/users", new { username = "fixture", password = Guid.NewGuid().ToString() });
      Assert.Equal(HttpStatusCode.Created, response.StatusCode);
      Assert.Equal("https://app.example.test", Assert.Single(response.Headers.GetValues("Access-Control-Allow-Origin")));
      var cookies = response.Headers.GetValues("Set-Cookie").ToArray();
      Assert.Equal(3, cookies.Length);
      foreach (var name in new[] { "__Host-token", "__Host-sessionId", "mol_auth" })
      {
        var cookie = Assert.Single(cookies, c => c.StartsWith(name + "="));
        foreach (var attr in new[] { "secure", "partitioned", "samesite=none", "path=/", "max-age=604800" }) Assert.Contains(attr, cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(name != "mol_auth", cookie.Contains("httponly", StringComparison.OrdinalIgnoreCase));
      }
      client.DefaultRequestHeaders.Remove("Origin");
      client.DefaultRequestHeaders.Add("Origin", "http://localhost:5173");
      var denied = await client.GetAsync("/health");
      Assert.False(denied.Headers.Contains("Access-Control-Allow-Origin"));
    }
    finally { File.Delete(file); }
  }

  [Fact]
  public async Task PublishedSessionTransport()
  {
    var rows = JsonSerializer.Deserialize<JsonElement[]>(await Published.Run("session.mjs"))!;
    Assert.Equal(8, rows.Length);
    foreach (var row in rows)
    {
      var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
      {
        ["AUTH_SCHEME"] = row.GetProperty("scheme").GetString(),
        ["MOL_CROSS_SITE_COOKIES"] = row.GetProperty("preview").GetString(),
        ["APP_ORIGIN"] = "https://trusted.example/app",
        ["SITE_ORIGIN"] = "https://site.example"
      }).Build();
      var policy = new SessionPolicy(config, new Host());
      var response = new DefaultHttpContext().Response;
      policy.Write(response, "value", "session");
      Assert.Equal(row.GetProperty("auth").GetString() + " value", response.Headers.Authorization.ToString());
      var expected = row.GetProperty("cookies");
      Assert.Equal(expected.GetArrayLength(), response.Headers.SetCookie.Count);
      var i = 0;
      foreach (var raw in response.Headers.SetCookie)
      {
        var cookie = SetCookieHeaderValue.Parse(raw);
        var item = expected[i++];
        Assert.Equal(item.GetProperty("name").GetString(), cookie.Name.Value);
        Assert.Equal(item.GetProperty("secure").GetBoolean(), cookie.Secure);
        Assert.Equal(item.GetProperty("sameSite").GetString(), cookie.SameSite.ToString().ToLowerInvariant());
        Assert.Equal(item.GetProperty("path").GetString(), cookie.Path.Value);
        Assert.Equal(item.GetProperty("httpOnly").GetBoolean(), cookie.HttpOnly);
        Assert.Equal(item.GetProperty("maxAge").GetDouble(), cookie.MaxAge!.Value.TotalMilliseconds);
        Assert.Equal(item.TryGetProperty("partitioned", out var flag) && flag.GetBoolean(), cookie.Extensions.Any(e => e.Value == "Partitioned"));
      }
      foreach (var source in row.GetProperty("sources").EnumerateArray())
      {
        var request = new DefaultHttpContext().Request;
        request.Method = source[0].GetString()!;
        request.Headers["Sec-Fetch-Site"] = source[1].GetString();
        request.Headers.Origin = source[2].GetString();
        request.Headers.Cookie = "__Host-token=cookie";
        if (source[3].GetString() is string scheme) request.Headers.Authorization = scheme + "  header";
        Assert.Equal(source[4].GetString(), policy.Read(request));
      }
    }
  }
}
