using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.IdentityModel.Tokens;
using Microsoft.Net.Http.Headers;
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

  private sealed class RecordingSink : ILogSink
  {
    public List<(Severity Level, string Message)> Entries { get; } = [];
    public void Write(Severity level, object?[] args) =>
      Entries.Add((level, string.Join(' ', args.Select(a => a?.ToString() ?? ""))));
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
  public async Task PublishedCoreFacadeSessionAndJsonWebTokenContract()
  {
    using var rsa = RSA.Create(2048);
    var rsaPrivate = rsa.ExportPkcs8PrivateKeyPem();
    var rsaPublic = rsa.ExportSubjectPublicKeyInfoPem();
    using var ec256 = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    var ec256Private = ec256.ExportPkcs8PrivateKeyPem();
    var ec256Public = ec256.ExportSubjectPublicKeyInfoPem();
    using var ec384 = ECDsa.Create(ECCurve.NamedCurves.nistP384);
    var ec384Private = ec384.ExportPkcs8PrivateKeyPem();
    var ec384Public = ec384.ExportSubjectPublicKeyInfoPem();
    using var ec512 = ECDsa.Create(ECCurve.NamedCurves.nistP521);
    var ec512Private = ec512.ExportPkcs8PrivateKeyPem();
    var ec512Public = ec512.ExportSubjectPublicKeyInfoPem();
    const string hsSecret = "0123456789abcdef0123456789abcdef0123456789abcdef";

    var provider = new JsonWebTokenProvider();
    var privMap = new Dictionary<string, string>
    {
      ["RS256"] = rsaPrivate,
      ["RS384"] = rsaPrivate,
      ["RS512"] = rsaPrivate,
      ["PS256"] = rsaPrivate,
      ["PS384"] = rsaPrivate,
      ["PS512"] = rsaPrivate,
      ["HS256"] = hsSecret,
      ["HS384"] = hsSecret,
      ["HS512"] = hsSecret,
      ["ES256"] = ec256Private,
      ["ES384"] = ec384Private,
      ["ES512"] = ec512Private,
    };
    var pubMap = new Dictionary<string, string>
    {
      ["RS256"] = rsaPublic,
      ["RS384"] = rsaPublic,
      ["RS512"] = rsaPublic,
      ["PS256"] = rsaPublic,
      ["PS384"] = rsaPublic,
      ["PS512"] = rsaPublic,
      ["HS256"] = hsSecret,
      ["HS384"] = hsSecret,
      ["HS512"] = hsSecret,
      ["ES256"] = ec256Public,
      ["ES384"] = ec384Public,
      ["ES512"] = ec512Public,
    };

    var csharpTokens = new Dictionary<string, string>();
    foreach (var (alg, key) in privMap)
      csharpTokens[alg] = provider.Sign(new JsonObject { ["alg"] = alg, ["role"] = "admin" }, new(Algorithm: alg, ExpiresIn: "5m"), key);

    var reference = JsonNode.Parse(await Published.Run("jwt.mjs", JsonSerializer.Serialize(new
    {
      mode = "contract",
      rsaPrivate,
      rsaPublic,
      ec256Private,
      ec256Public,
      ec384Private,
      ec384Public,
      ec512Private,
      ec512Public,
      hsSecret,
      csharpTokens,
    })))!;

    // Verify every JS-signed token across all 12 algorithms
    foreach (var (alg, node) in reference["signedByJs"]!.AsObject())
    {
      var verified = provider.Verify(node!.GetValue<string>(), new(Algorithms: [alg]), pubMap[alg]).AsObject();
      Assert.Equal(alg, verified["alg"]!.GetValue<string>());
      Assert.Equal("js", verified["from"]!.GetValue<string>());
      Assert.True(verified["nested"]!["ok"]!.GetValue<bool>());
      Assert.Equal(900, verified["exp"]!.GetValue<long>() - verified["iat"]!.GetValue<long>());
    }

    // Default HS256 when alg is unset
    var csDefaultHs = provider.Sign(new JsonObject { ["sub"] = "default-hs" }, null, hsSecret);
    Assert.Equal("HS256", provider.Decode(csDefaultHs, new(Complete: true))!["header"]!["alg"]!.GetValue<string>());
    Assert.Equal("default-hs", provider.Verify(reference["defaultHs"]!.GetValue<string>(), null, hsSecret)["sub"]!.GetValue<string>());

    // Rich options: header-only alg, keyid, audience, issuer, subject, jwtid, complete verification
    var richJs = reference["richToken"]!.GetValue<string>();
    var richComplete = provider.Verify(
      richJs,
      new(Algorithms: ["HS384"], Audience: "admin", Issuer: new[] { "https://other.test", "https://issuer.test" }, Subject: "user-42", MaxAge: "1h", Complete: true),
      hsSecret).AsObject();
    Assert.True(JsonNode.DeepEquals(reference["richComplete"], richComplete));

    var csRich = provider.Sign(
      new JsonObject { ["role"] = "editor" },
      new(
        ExpiresIn: "15m",
        NotBefore: 0,
        Audience: new[] { "app", "admin" },
        Issuer: "https://issuer.test",
        Subject: "user-42",
        JwtId: "jti-99",
        KeyId: "kid-1",
        Header: new Dictionary<string, object?> { ["alg"] = "HS384", ["x-custom"] = "yes" }),
      hsSecret);
    var csRichComplete = provider.Verify(
      csRich,
      new(Algorithms: ["HS384"], Audience: "app", Issuer: "https://issuer.test", Subject: "user-42", MaxAge: "1h", Complete: true),
      hsSecret).AsObject();
    Assert.Equal("kid-1", csRichComplete["header"]!["kid"]!.GetValue<string>());
    Assert.Equal("yes", csRichComplete["header"]!["x-custom"]!.GetValue<string>());
    Assert.Equal("jti-99", csRichComplete["payload"]!["jti"]!.GetValue<string>());

    // Exact sign error parity
    var signErrors = reference["signErrors"]!.AsObject();
    Assert.Equal(signErrors["missingKey"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => provider.Sign(new JsonObject { ["a"] = 1 }, new(Algorithm: "HS256"))).Message);
    Assert.Equal(signErrors["protoHeader"]!.GetValue<string>(), Assert.Throws<ArgumentException>(() => provider.Sign(new JsonObject { ["a"] = 1 }, new(Algorithm: "HS256", Header: new Dictionary<string, object?> { ["__proto__"] = "bad" }), hsSecret)).Message);
    Assert.Equal(signErrors["noneAlg"]!.GetValue<string>(), Assert.Throws<ArgumentException>(() => provider.Sign(new JsonObject { ["a"] = 1 }, new(Algorithm: "none"), hsSecret)).Message);
    Assert.Equal(signErrors["badAlg"]!.GetValue<string>(), Assert.Throws<ArgumentException>(() => provider.Sign(new JsonObject { ["a"] = 1 }, new(Algorithm: "RS128"), rsaPrivate)).Message);
    Assert.Equal(signErrors["headerAlgMismatch"]!.GetValue<string>(), Assert.Throws<ArgumentException>(() => provider.Sign(new JsonObject { ["a"] = 1 }, new(Algorithm: "HS256", Header: new Dictionary<string, object?> { ["alg"] = "HS512" }), hsSecret)).Message);
    Assert.Equal(signErrors["expConflict"]!.GetValue<string>(), Assert.Throws<ArgumentException>(() => provider.Sign(new JsonObject { ["a"] = 1, ["exp"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 60 }, new(Algorithm: "HS256", ExpiresIn: 60), hsSecret)).Message);

    // Exact verify error parity
    var validHs = provider.Sign(new JsonObject { ["a"] = 1 }, new(Algorithm: "HS256", ExpiresIn: 60), hsSecret);
    var expiredHs = provider.Sign(new JsonObject { ["a"] = 1 }, new(Algorithm: "HS256", ExpiresIn: -10), hsSecret);
    var futureHs = provider.Sign(new JsonObject { ["a"] = 1 }, new(Algorithm: "HS256", NotBefore: 3600), hsSecret);
    var verifyErrors = reference["verifyErrors"]!.AsObject();
    Assert.Equal(verifyErrors["missingKey"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => provider.Verify(validHs, new(Algorithms: ["HS256"]))).Message);
    Assert.Equal(verifyErrors["emptyAlgs"]!.GetValue<string>(), Assert.Throws<ArgumentException>(() => provider.Verify(validHs, new(Algorithms: []), hsSecret)).Message);
    Assert.Equal(verifyErrors["noneAlgs"]!.GetValue<string>(), Assert.Throws<ArgumentException>(() => provider.Verify(validHs, new(Algorithms: ["none"]), hsSecret)).Message);
    Assert.Equal(verifyErrors["badIssuer"]!.GetValue<string>(), Assert.Throws<ArgumentException>(() => provider.Verify(validHs, new(Algorithms: ["HS256"], Issuer: "   "), hsSecret)).Message);
    Assert.Equal(verifyErrors["badIssuerArray"]!.GetValue<string>(), Assert.Throws<ArgumentException>(() => provider.Verify(validHs, new(Algorithms: ["HS256"], Issuer: new[] { "ok", "" }), hsSecret)).Message);
    Assert.Equal(verifyErrors["badAudience"]!.GetValue<string>(), Assert.Throws<ArgumentException>(() => provider.Verify(validHs, new(Algorithms: ["HS256"], Audience: Array.Empty<string>()), hsSecret)).Message);
    Assert.Equal(verifyErrors["badSubject"]!.GetValue<string>(), Assert.Throws<ArgumentException>(() => provider.Verify(validHs, new(Algorithms: ["HS256"], Subject: ""), hsSecret)).Message);
    Assert.Equal(verifyErrors["badMaxAge"]!.GetValue<string>(), Assert.Throws<ArgumentException>(() => provider.Verify(validHs, new(Algorithms: ["HS256"], MaxAge: ""), hsSecret)).Message);
    Assert.Equal(verifyErrors["badMaxAgeNaN"]!.GetValue<string>(), Assert.Throws<ArgumentException>(() => provider.Verify(validHs, new(Algorithms: ["HS256"], MaxAge: double.NaN), hsSecret)).Message);
    Assert.Equal(verifyErrors["negClockTol"]!.GetValue<string>(), Assert.Throws<ArgumentOutOfRangeException>(() => provider.Verify(validHs, new(Algorithms: ["HS256"], ClockTolerance: -1), hsSecret)).Message);
    Assert.Equal(verifyErrors["ignoreExpRefused"]!.GetValue<string>(), Assert.Throws<SecurityTokenExpiredException>(() => provider.Verify(expiredHs, new(Algorithms: ["HS256"], IgnoreExpiration: true), hsSecret)).Message);
    Assert.Equal(verifyErrors["ignoreNbfRefused"]!.GetValue<string>(), Assert.Throws<SecurityTokenNotYetValidException>(() => provider.Verify(futureHs, new(Algorithms: ["HS256"], IgnoreNotBefore: true), hsSecret)).Message);
    Assert.Equal(verifyErrors["maxAgeZeroRejected"]!.GetValue<string>(), Assert.Throws<SecurityTokenExpiredException>(() => provider.Verify(validHs, new(Algorithms: ["HS256"], MaxAge: 0), hsSecret)).Message);

    // Clock tolerance allows near-expired token
    var justExpired = provider.Sign(new JsonObject { ["a"] = 1 }, new(Algorithm: "HS256", ExpiresIn: -2), hsSecret);
    Assert.Equal(1, provider.Verify(justExpired, new(Algorithms: ["HS256"], ClockTolerance: 5), hsSecret)["a"]!.GetValue<int>());

    // Decode edge cases
    var decodeCases = reference["decodeCases"]!.AsObject();
    Assert.Null(provider.Decode(""));
    Assert.Null(provider.Decode("a.b"));
    Assert.Null(provider.Decode("not-json.e30.sig"));
    var rawNonJson = WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes("{\"alg\":\"HS256\"}")) + "." + WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes("plain-text")) + ".sig";
    Assert.Equal(decodeCases["rawDefault"]!.GetValue<string>(), provider.Decode(rawNonJson)!.GetValue<string>());
    Assert.True(JsonNode.DeepEquals(decodeCases["rawComplete"], provider.Decode(rawNonJson, new(Complete: true))));
    Assert.ThrowsAny<JsonException>(() => provider.Decode(rawNonJson, new(Json: true)));

    // Core JwtApi facade + defaults + invalid JWT_ALGORITHM fallback + key helpers + verify-only mode
    var bonds = new Bonds([]);
    var sink = new RecordingSink();
    var envMap = new Dictionary<string, string?>
    {
      ["JWT_PRIVATE_KEY"] = rsaPrivate.Replace("\n", "\\n"),
      ["JWT_ALGORITHM"] = "rs256",
    };
    var jwtApi = new JwtApi(bonds, k => envMap.GetValueOrDefault(k), logger: sink);
    Assert.Equal(reference["defaults"]!["algorithm"]!.GetValue<string>(), jwtApi.Algorithm);
    Assert.Equal(reference["defaults"]!["expiresTime"]!.GetValue<long>(), jwtApi.ExpiresTime);
    Assert.Equal(reference["defaults"]!["refreshTime"]!.GetValue<long>(), jwtApi.RefreshTime);
    Assert.Contains(sink.Entries, e => e.Level == Severity.Warn && e.Message.Contains("JWT_ALGORITHM is set to \"rs256\""));
    Assert.False(jwtApi.HasProvider());
    Assert.Throws<InvalidOperationException>(() => bonds.ValidateBonds());
    jwtApi.SetProvider(provider);
    Assert.True(jwtApi.HasProvider());
    Assert.Same(provider, jwtApi.GetProvider());
    bonds.ValidateBonds();
    Assert.Equal(rsaPublic, jwtApi.PublicKey);

    var coreSigned = jwtApi.Sign(new JsonObject { ["userId"] = "core-1" });
    var coreVerified = jwtApi.Verify(coreSigned).AsObject();
    Assert.Equal("core-1", coreVerified["userId"]!.GetValue<string>());
    Assert.Equal(604800, coreVerified["exp"]!.GetValue<long>() - coreVerified["iat"]!.GetValue<long>());
    Assert.Equal("core-1", jwtApi.Decode(coreSigned)!["userId"]!.GetValue<string>());

    // Session facade dispatch (sync -> async -> uninitialized)
    var uninitSession = new JwtSessionApi(new Bonds([]));
    Assert.Equal("Load the synchronous JWT provider before using a session.", Assert.Throws<InvalidOperationException>(() => uninitSession.SignSync(new JsonObject())).Message);
    var syncSessTok = jwtApi.Session.SignSync(new JsonObject { ["userId"] = "u-sync" });
    Assert.Equal("u-sync", (await jwtApi.Session.VerifyAsync(syncSessTok))["userId"]!.GetValue<string>());
    jwtApi.Session.SetAsyncProvider(new WebCryptoJwt(hsSecret, 120));
    Assert.Equal(reference["asyncSignSyncErr"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => jwtApi.Session.SignSync(new JsonObject { ["userId"] = "u-async" })).Message);
    var asyncSessTok = await jwtApi.Session.SignAsync(new JsonObject { ["userId"] = "u-async" });
    Assert.Equal("u-async", (await jwtApi.Session.VerifyAsync(asyncSessTok))["userId"]!.GetValue<string>());
    Assert.Equal("u-async", (await jwtApi.Session.DecodeAsync(asyncSessTok))!["userId"]!.GetValue<string>());

    // GenerateKeyPair + WriteKeys + verify-only RsaSessionTokens
    var generated = JwtKeyManager.GenerateKeyPair();
    Assert.Contains("BEGIN PUBLIC KEY", generated.PublicKey);
    Assert.Contains("BEGIN PRIVATE KEY", generated.PrivateKey);
    var keyDir = Directory.CreateTempSubdirectory("mol-write-keys-");
    try
    {
      JwtKeyManager.WriteKeys(keyDir.FullName, sink);
      Assert.True(File.Exists(Path.Combine(keyDir.FullName, "jwt_private_key.pem")));
      Assert.True(File.Exists(Path.Combine(keyDir.FullName, "jwt_public_key.pem")));
      var devSink = new RecordingSink();
      var loaded = JwtKeyManager.LoadKeys(k => k switch
      {
        "NODE_ENV" => "development",
        "JWT_KEYS_DIR" => keyDir.FullName,
        "JWT_PUBLIC_KEY" => rsaPublic,
        _ => null,
      }, logger: devSink);
      Assert.Equal(rsaPublic, loaded.PublicKey);
      Assert.Contains(devSink.Entries, e => e.Level == Severity.Warn && e.Message.Contains("JWT_PUBLIC_KEY is set but JWT_PRIVATE_KEY is not"));
    }
    finally { keyDir.Delete(true); }

    using var signerRsa = new RsaSessionTokens(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["JWT_PRIVATE_KEY"] = rsaPrivate }).Build(), new Host(), TimeProvider.System);
    using var verifyOnlyRsa = new RsaSessionTokens(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["JWT_PUBLIC_KEY"] = rsaPublic }).Build(), new Host(), TimeProvider.System);
    var sessionClaims = new SessionClaims(Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
    var now = DateTimeOffset.UtcNow;
    var verifyOnlyTok = signerRsa.Sign(sessionClaims, now, now.AddMinutes(5));
    Assert.Equal(sessionClaims, await verifyOnlyRsa.VerifyAsync(verifyOnlyTok));
    Assert.Throws<InvalidOperationException>(() => verifyOnlyRsa.Sign(sessionClaims, now, now.AddMinutes(5)));

    // Secret definitions parity
    var secrets = new Secrets(new Bonds([]), new InstalledBonds(["@molecule/api-jwt-jsonwebtoken"]));
    foreach (var expectedSecret in reference["secrets"]!.AsArray())
    {
      var key = expectedSecret!["key"]!.GetValue<string>();
      var actual = secrets.GetSecretDefinition(key);
      Assert.NotNull(actual);
      Assert.Equal(expectedSecret["description"]!.GetValue<string>(), actual!.Description);
      Assert.Equal(expectedSecret["required"]!.GetValue<bool>(), actual.Required);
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
