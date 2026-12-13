using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Configuration;
using Molecule.Core;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Molecule.Tests;

public class OAuthOidcTests
{
  private static readonly JsonSerializerOptions JsonWebNoNull = new(JsonSerializerDefaults.Web)
  {
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
  };

  private static JsonNode? ToJson(object? value) =>
    value == null ? null : JsonNode.Parse(JsonSerializer.Serialize(value, JsonWebNoNull));

  private sealed class ManualTimeProvider(DateTimeOffset initial) : TimeProvider
  {
    public DateTimeOffset Current { get; set; } = initial;
    public override DateTimeOffset GetUtcNow() => Current;
  }

  private sealed class RecordingAnalytics : IAnalytics
  {
    public JsonArray Events { get; } = [];
    public Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default)
    {
      Events.Add(new JsonObject
      {
        ["name"] = name,
        ["properties"] = JsonSerializer.SerializeToNode(properties, JsonSerializerOptions.Web)
      });
      return Task.CompletedTask;
    }
  }

  private sealed class RecordingLogger : ILogSink
  {
    public JsonArray Levels { get; } = [];
    public void Write(Severity level, params object?[] args) =>
      Levels.Add(level.ToString().ToLowerInvariant());
  }

  private sealed class FuncWire(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> handler) : HttpMessageHandler
  {
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
      handler(request, cancellationToken);
  }

  private sealed class StepWire(JsonArray steps) : HttpMessageHandler
  {
    public List<(string Method, string Url, string? Body, JsonObject Headers)> Requests { get; } = [];
    private int index;

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      var headers = new JsonObject();
      foreach (var pair in req.Headers) headers[pair.Key.ToLowerInvariant()] = string.Join(", ", pair.Value);
      string? body = null;
      if (req.Content != null)
      {
        headers["content-type"] = req.Content.Headers.ContentType!.ToString();
        body = await req.Content.ReadAsStringAsync(cancel);
      }
      Requests.Add((req.Method.Method, req.RequestUri!.OriginalString, body, headers));

      var step = steps[Math.Min(index, steps.Count - 1)]!.AsObject();
      index++;
      int status = step["status"]?.GetValue<int>() ?? 200;
      if (step["throwMessage"]?.GetValue<string>() is { } throwMsg)
      {
        if (step["leakClientSecret"]?.GetValue<bool>() == true && body != null)
        {
          var parsedBody = QueryHelpers.ParseQuery(body);
          throwMsg = throwMsg.Replace("__CLIENT_SECRET__", parsedBody["client_secret"].ToString(), StringComparison.Ordinal);
        }
        throw new HttpRequestException(throwMsg, null, step["status"] != null ? (HttpStatusCode)status : null);
      }
      if (step.TryGetPropertyValue("rawText", out var rawNode) && rawNode != null)
      {
        return new HttpResponseMessage((HttpStatusCode)status)
        {
          Content = new StringContent(rawNode.GetValue<string>(), Encoding.UTF8, "text/plain")
        };
      }
      var bodyJson = step["body"]?.ToJsonString() ?? "";
      return new HttpResponseMessage((HttpStatusCode)status)
      {
        Content = new StringContent(bodyJson, Encoding.UTF8, "application/json")
      };
    }
  }

  private static IConfiguration BuildConfig(JsonObject? env)
  {
    Dictionary<string, string?> dict = [];
    if (env != null)
    {
      foreach (var (k, v) in env)
      {
        if (v != null) dict[k] = v.GetValue<string>();
      }
    }
    return new ConfigurationBuilder().AddInMemoryCollection(dict).Build();
  }

  private static (AnalyticsApi Analytics, RecordingAnalytics Recorder, RecordingLogger Logger) CreateObservability()
  {
    var bonds = new Bonds([]);
    var recorder = new RecordingAnalytics();
    bonds.Bond("analytics", recorder);
    var analytics = new AnalyticsApi(bonds);
    analytics.ResetBondFailureThrottleForTests();
    return (analytics, recorder, new RecordingLogger());
  }

  private static async Task<(JsonObject Reference, ECDsa EcKey, string EcPrivatePem, AppleJwk AppleJwkA, AppleJwk AppleJwkB, MicrosoftJwk MsJwkA, long NowSec)> RunReferenceFixtures()
  {
    var ec = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    var ecPrivatePem = ec.ExportPkcs8PrivateKeyPem() + "\n";
    var ecPublicPem = ec.ExportSubjectPublicKeyInfoPem() + "\n";

    using var rsaA = RSA.Create(2048);
    var rsaAParams = rsaA.ExportParameters(false);
    var rsaAN = WebEncoders.Base64UrlEncode(rsaAParams.Modulus!);
    var rsaAE = WebEncoders.Base64UrlEncode(rsaAParams.Exponent!);
    var rsaAPrivatePem = rsaA.ExportPkcs8PrivateKeyPem() + "\n";

    using var rsaB = RSA.Create(2048);
    var rsaBParams = rsaB.ExportParameters(false);
    var rsaBN = WebEncoders.Base64UrlEncode(rsaBParams.Modulus!);
    var rsaBE = WebEncoders.Base64UrlEncode(rsaBParams.Exponent!);
    var rsaBPrivatePem = rsaB.ExportPkcs8PrivateKeyPem() + "\n";

    var nowSec = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    var csharpClientSecret = OAuthApple.CreateAppleClientSecret(new("TEAM123456", "com.example.app", "KEY1234567", ecPrivatePem));
    var csharpEscapedClientSecret = OAuthApple.CreateAppleClientSecret(new("TEAM123456", "com.example.app", "KEY1234567", ecPrivatePem.Replace("\n", "\\n", StringComparison.Ordinal)));

    var input = JsonSerializer.Serialize(new
    {
      ecPrivatePem,
      ecPublicPem,
      csharpClientSecret,
      csharpEscapedClientSecret,
      rsaAPrivatePem,
      rsaAJwk = new { kty = "RSA", n = rsaAN, e = rsaAE },
      rsaBPrivatePem,
      rsaBJwk = new { kty = "RSA", n = rsaBN, e = rsaBE },
      nowSec
    });

    var output = await Published.Run("oauth-oidc.mjs", input);
    var reference = JsonNode.Parse(output)!.AsObject();
    var appleJwkA = new AppleJwk("RSA", "AIDOPK1", rsaAN, rsaAE, "sig", "RS256");
    var appleJwkB = new AppleJwk("RSA", "OLD-KID", rsaBN, rsaBE, "sig", "RS256");
    var msJwkA = new MicrosoftJwk("RSA", "kid-A", rsaAN, rsaAE, "sig", "RS256", null, "https://login.microsoftonline.com/{tenantid}/v2.0");
    return (reference, ec, ecPrivatePem, appleJwkA, appleJwkB, msJwkA, nowSec);
  }

  private static (JsonObject Header, JsonObject Payload) VerifyEs256Jwt(ECDsa ec, string token)
  {
    var parts = token.Split('.');
    Assert.Equal(3, parts.Length);
    var valid = ec.VerifyData(
      Encoding.ASCII.GetBytes($"{parts[0]}.{parts[1]}"),
      WebEncoders.Base64UrlDecode(parts[2]),
      HashAlgorithmName.SHA256,
      DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
    Assert.True(valid, "ES256 JWT signature verification failed");
    var header = JsonNode.Parse(WebEncoders.Base64UrlDecode(parts[0]))!.AsObject();
    var payload = JsonNode.Parse(WebEncoders.Base64UrlDecode(parts[1]))!.AsObject();
    return (header, payload);
  }

  [Fact]
  public async Task PublishedAppleOAuth()
  {
    var (reference, ec, ecPrivatePem, appleJwkA, appleJwkB, _, _) = await RunReferenceFixtures();
    using var ecHandle = ec;
    var appleRef = reference["apple"]!.AsObject();

    // 1. Constants
    var constants = appleRef["constants"]!.AsObject();
    Assert.Equal(OAuthApple.ServerName, constants["serverName"]!.GetValue<string>());
    Assert.Equal(OAuthApple.AuthorizationUrl, constants["APPLE_AUTHORIZATION_URL"]!.GetValue<string>());
    Assert.Equal(OAuthApple.DefaultScope, constants["DEFAULT_APPLE_SCOPE"]!.GetValue<string>());
    Assert.Equal(OAuthApple.TokenUrl, constants["APPLE_TOKEN_URL"]!.GetValue<string>());
    Assert.Equal(OAuthApple.JwksUrl, constants["APPLE_JWKS_URL"]!.GetValue<string>());
    Assert.Equal(OAuthApple.IdTokenIssuer, constants["APPLE_ID_TOKEN_ISSUER"]!.GetValue<string>());
    Assert.Equal(OAuthApple.ClientSecretDefaultLifetimeSeconds, constants["APPLE_CLIENT_SECRET_DEFAULT_LIFETIME_SECONDS"]!.GetValue<int>());
    Assert.Equal(OAuthApple.ClientSecretMaxLifetimeSeconds, constants["APPLE_CLIENT_SECRET_MAX_LIFETIME_SECONDS"]!.GetValue<int>());
    Assert.Equal(OAuthApple.JwksCacheTtlMs, constants["JWKS_CACHE_TTL_MS"]!.GetValue<int>());

    // 2. GetAuthorizationUrl
    var authUrls = appleRef["authorizationUrls"]!.AsArray();
    Assert.Equal(6, authUrls.Count);
    foreach (var entry in authUrls)
    {
      var tc = entry!.AsObject();
      var cfg = new ConfigurationBuilder().AddInMemoryCollection(
        tc["clientId"]?.GetValue<string>() is { } cid
          ? new Dictionary<string, string?> { ["OAUTH_APPLE_CLIENT_ID"] = cid }
          : new Dictionary<string, string?>()).Build();
      using var client = new HttpClient(new FuncWire((_, _) => throw new InvalidOperationException("unexpected HTTP")));
      var api = new OAuthApple(cfg, client);
      var opts = tc["options"]!.AsObject();
      var observed = new JsonObject();
      try
      {
        observed["url"] = api.GetAuthorizationUrl(new AppleAuthorizationUrlOptions(
          opts["state"]!.GetValue<string>(),
          opts["redirectUri"]!.GetValue<string>(),
          opts["scope"]?.GetValue<string>(),
          opts["nonce"]?.GetValue<string>(),
          opts["responseMode"]?.GetValue<string>()));
      }
      catch (Exception e) when (e is ArgumentException or InvalidOperationException)
      {
        observed["error"] = e.Message;
      }
      Assert.True(JsonNode.DeepEquals(tc["outcome"], observed), $"apple authUrl {tc["label"]} expected {tc["outcome"]} got {observed}");
    }

    // 3. CreateAppleClientSecret cross-runtime verification + validation errors
    var secretRef = appleRef["clientSecret"]!.AsObject();
    foreach (var key in new[] { "csharpVerified", "csharpEscapedVerified" })
    {
      var verified = secretRef[key]!.AsObject();
      Assert.Equal("ES256", verified["header"]!["alg"]!.GetValue<string>());
      Assert.Equal("KEY1234567", verified["header"]!["kid"]!.GetValue<string>());
      Assert.Equal("TEAM123456", verified["payload"]!["iss"]!.GetValue<string>());
      Assert.Equal("com.example.app", verified["payload"]!["sub"]!.GetValue<string>());
      Assert.Equal("https://appleid.apple.com", verified["payload"]!["aud"]!.GetValue<string>());
      Assert.Equal(300, verified["payload"]!["exp"]!.GetValue<long>() - verified["payload"]!["iat"]!.GetValue<long>());
    }
    var nodeSigned = secretRef["nodeSigned"]!.AsObject();
    var (nHeader, nPayload) = VerifyEs256Jwt(ec, nodeSigned["token"]!.GetValue<string>());
    Assert.Equal("ES256", nHeader["alg"]!.GetValue<string>());
    Assert.Equal("KEY1234567", nHeader["kid"]!.GetValue<string>());
    Assert.Equal(600, nPayload["exp"]!.GetValue<long>() - nPayload["iat"]!.GetValue<long>());
    var (_, escPayload) = VerifyEs256Jwt(ec, nodeSigned["escapedToken"]!.GetValue<string>());
    Assert.Equal(300, escPayload["exp"]!.GetValue<long>() - escPayload["iat"]!.GetValue<long>());
    var (_, maxPayload) = VerifyEs256Jwt(ec, nodeSigned["maxLifetimeToken"]!.GetValue<string>());
    Assert.Equal(OAuthApple.ClientSecretMaxLifetimeSeconds, maxPayload["exp"]!.GetValue<long>() - maxPayload["iat"]!.GetValue<long>());

    var maxToken = OAuthApple.CreateAppleClientSecret(new("TEAM123456", "com.example.app", "KEY1234567", ecPrivatePem, OAuthApple.ClientSecretMaxLifetimeSeconds));
    var (_, csMaxPayload) = VerifyEs256Jwt(ec, maxToken);
    Assert.Equal(OAuthApple.ClientSecretMaxLifetimeSeconds, csMaxPayload["exp"]!.GetValue<long>() - csMaxPayload["iat"]!.GetValue<long>());

    var secretErrorInputs = new Dictionary<string, AppleClientSecretInput>
    {
      ["missing_teamId"] = new("", "com.example.app", "KEY1234567", ecPrivatePem),
      ["missing_clientId"] = new("TEAM123456", "", "KEY1234567", ecPrivatePem),
      ["missing_keyId"] = new("TEAM123456", "com.example.app", "", ecPrivatePem),
      ["missing_privateKey"] = new("TEAM123456", "com.example.app", "KEY1234567", ""),
      ["zero_lifetime"] = new("TEAM123456", "com.example.app", "KEY1234567", ecPrivatePem, 0),
      ["negative_lifetime"] = new("TEAM123456", "com.example.app", "KEY1234567", ecPrivatePem, -1),
      ["over_max_lifetime"] = new("TEAM123456", "com.example.app", "KEY1234567", ecPrivatePem, OAuthApple.ClientSecretMaxLifetimeSeconds + 1),
      ["fractional_lifetime"] = new("TEAM123456", "com.example.app", "KEY1234567", ecPrivatePem, 0.5),
      ["nan_lifetime"] = new("TEAM123456", "com.example.app", "KEY1234567", ecPrivatePem, double.NaN),
      ["malformed_pem"] = new("TEAM123456", "com.example.app", "KEY1234567", "NOT-A-REAL-PEM-SECRET")
    };
    foreach (var entry in secretRef["errors"]!.AsArray())
    {
      var label = entry!["label"]!.GetValue<string>();
      var expectedMsg = entry["error"]!.GetValue<string>();
      var ex = Assert.ThrowsAny<Exception>(() => OAuthApple.CreateAppleClientSecret(secretErrorInputs[label]));
      Assert.Equal(expectedMsg, ex.Message);
      Assert.DoesNotContain("NOT-A-REAL-PEM-SECRET", ex.Message);
    }

    // 4. JwkToPem
    var jwkPemRef = appleRef["jwkToPem"]!.AsObject();
    var csharpPem = OAuthApple.JwkToPem(appleJwkA);
    Assert.Equal(jwkPemRef["validPem"]!.GetValue<string>(), csharpPem);
    Assert.Equal(csharpPem, OAuthApple.JwkToPem(appleJwkA));
    Assert.NotEqual(csharpPem, OAuthApple.JwkToPem(appleJwkB));
    Assert.Throws<ArgumentException>(() => OAuthApple.JwkToPem(new AppleJwk("NOT-A-KEY-TYPE", "x", "", "")));

    // 5. GetAppleJwks cache, TTL, reset, empty keys, cooldown, concurrent failure dedup
    var jwksRef = appleRef["jwks"]!.AsObject();
    {
      var clock = new ManualTimeProvider(DateTimeOffset.FromUnixTimeSeconds(1_700_000_000));
      int calls = 0;
      var emptyKidObj = new { kty = appleJwkB.Kty, kid = "", use = appleJwkB.Use, alg = appleJwkB.Alg, n = appleJwkB.N, e = appleJwkB.E };
      var jwksJson = JsonSerializer.Serialize(new
      {
        keys = new object[]
        {
          new { kty = appleJwkA.Kty, kid = appleJwkA.Kid, use = appleJwkA.Use, alg = appleJwkA.Alg, n = appleJwkA.N, e = appleJwkA.E },
          emptyKidObj,
          new { kty = appleJwkB.Kty, kid = appleJwkB.Kid, use = appleJwkB.Use, alg = appleJwkB.Alg, n = appleJwkB.N, e = appleJwkB.E }
        }
      });
      using var http = new HttpClient(new FuncWire((_, _) =>
      {
        calls++;
        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
          Content = new StringContent(jwksJson, Encoding.UTF8, "application/json")
        });
      }));
      var api = new OAuthApple(new ConfigurationBuilder().Build(), http, clock);
      var first = await api.GetAppleJwks();
      await api.GetAppleJwks();
      Assert.Equal(jwksRef["initialKeys"]!.AsArray().Select(k => k!.GetValue<string>()).ToArray(), first.Keys.ToArray());
      Assert.Equal(jwksRef["cachedCalls"]!.GetValue<int>(), calls);

      // Cooldown on refreshOnMiss
      await api.GetAppleJwks(refreshOnMiss: true);
      await api.GetAppleJwks(refreshOnMiss: true);
      Assert.Equal(2, calls);
      clock.Current = clock.Current.AddMilliseconds(30_001);
      await api.GetAppleJwks(refreshOnMiss: true);
      Assert.Equal(3, calls);

      // TTL expiration
      clock.Current = clock.Current.AddMilliseconds(OAuthApple.JwksCacheTtlMs + 1);
      await api.GetAppleJwks();
      Assert.Equal(4, calls);

      // ResetJwksCache
      api.ResetJwksCache();
      await api.GetAppleJwks();
      Assert.Equal(5, calls);

      // Empty keys response
      var (emptyAnalytics, emptyRec, _) = CreateObservability();
      using var emptyHttp = new HttpClient(new FuncWire((_, _) =>
        Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
          Content = new StringContent("{\"keys\":[]}", Encoding.UTF8, "application/json")
        })));
      var emptyApi = new OAuthApple(new ConfigurationBuilder().Build(), emptyHttp, clock, emptyAnalytics);
      var emptyMap = await emptyApi.GetAppleJwks();
      Assert.Equal(jwksRef["emptySize"]!.GetValue<int>(), emptyMap.Count);
      Assert.True(JsonNode.DeepEquals(jwksRef["emptyFailures"], emptyRec.Events));

      // Concurrent failure dedup
      var (failAnalytics, failRec, _) = CreateObservability();
      var gate = new TaskCompletionSource<HttpResponseMessage>();
      int failCalls = 0;
      using var failHttp = new HttpClient(new FuncWire((_, _) =>
      {
        Interlocked.Increment(ref failCalls);
        return gate.Task;
      }));
      var failApi = new OAuthApple(new ConfigurationBuilder().Build(), failHttp, clock, failAnalytics);
      var t1 = failApi.GetAppleJwks();
      var t2 = failApi.GetAppleJwks();
      gate.SetException(new HttpRequestException("private upstream error"));
      var ex1 = await Assert.ThrowsAsync<SigningKeyRequestError>(() => t1);
      var ex2 = await Assert.ThrowsAsync<SigningKeyRequestError>(() => t2);
      Assert.Equal(jwksRef["concurrentFailCalls"]!.GetValue<int>(), failCalls);
      Assert.True(jwksRef["concurrentSameInstance"]!.GetValue<bool>());
      Assert.Same(ex1, ex2);
      Assert.Equal(jwksRef["concurrentMessage"]!.GetValue<string>(), ex1.Message);
      Assert.True(JsonNode.DeepEquals(jwksRef["concurrentFailures"], failRec.Events));
    }

    // 6. VerifyIdToken & GetUserInfo
    var idTokenCases = appleRef["idTokenCases"]!.AsArray();
    Assert.Equal(20, idTokenCases.Count);
    foreach (var entry in idTokenCases)
    {
      var tc = entry!.AsObject();
      var label = tc["label"]!.GetValue<string>();
      var (analytics, recorder, _) = CreateObservability();
      var cfg = new ConfigurationBuilder().AddInMemoryCollection(
        tc["clientId"]?.GetValue<string>() is { } cid
          ? new Dictionary<string, string?> { ["OAUTH_APPLE_CLIENT_ID"] = cid }
          : new Dictionary<string, string?>()).Build();
      var wire = new StepWire(tc["jwksSteps"]!.AsArray());
      using var client = new HttpClient(wire);
      var api = new OAuthApple(cfg, client, analytics: analytics);
      var token = tc["token"]!.GetValue<string>();
      bool viaGetUserInfo = tc["viaGetUserInfo"]?.GetValue<bool>() == true;
      var observed = new JsonObject();
      try
      {
        var claims = viaGetUserInfo ? await api.GetUserInfo(token) : await api.VerifyIdToken(token);
        observed["claims"] = claims.Raw!.DeepClone();
      }
      catch (Exception e)
      {
        observed["error"] = e.Message;
      }
      Assert.True(JsonNode.DeepEquals(tc["outcome"], observed), $"apple idToken {label} expected {tc["outcome"]} got {observed}");
      Assert.Equal(tc["httpCalls"]!.GetValue<int>(), wire.Requests.Count);
      Assert.True(JsonNode.DeepEquals(tc["failures"], recorder.Events), $"apple idToken {label} failures expected {tc["failures"]} got {recorder.Events}");
    }

    // 7. ExchangeCodeForTokens & RefreshAccessToken
    var tokenCases = appleRef["tokenCases"]!.AsArray();
    Assert.Equal(12, tokenCases.Count);
    foreach (var entry in tokenCases)
    {
      var tc = entry!.AsObject();
      var label = tc["label"]!.GetValue<string>();
      var (analytics, recorder, _) = CreateObservability();
      var cfg = BuildConfig(tc["env"]!.AsObject());
      var wire = new StepWire(new JsonArray(tc["step"]!.DeepClone()));
      using var client = new HttpClient(wire);
      var api = new OAuthApple(cfg, client, analytics: analytics);
      var op = tc["op"]!.GetValue<string>();
      var arg = tc["arg"]!.GetValue<string>();
      var redirectUri = tc["redirectUri"]?.GetValue<string>();
      var observed = new JsonObject();
      try
      {
        var result = op == "exchange"
          ? await api.ExchangeCodeForTokens(arg, redirectUri)
          : await api.RefreshAccessToken(arg);
        observed["result"] = ToJson(result);
      }
      catch (OAuthHttpException e)
      {
        observed["error"] = e.Message;
        observed["status"] = e.Status;
      }
      Assert.True(JsonNode.DeepEquals(tc["outcome"], observed), $"apple token {label} expected {tc["outcome"]} got {observed}");
      Assert.True(JsonNode.DeepEquals(tc["failures"], recorder.Events), $"apple token {label} failures expected {tc["failures"]} got {recorder.Events}");

      var expectedReqs = tc["requests"]!.AsArray();
      Assert.Equal(expectedReqs.Count, wire.Requests.Count);
      for (int i = 0; i < expectedReqs.Count; i++)
      {
        var expReq = expectedReqs[i]!.AsObject();
        var actReq = wire.Requests[i];
        Assert.Equal(expReq["url"]!.GetValue<string>(), actReq.Url);
        Assert.Equal("error", expReq["redirect"]!.GetValue<string>());
        Assert.Equal(15000, expReq["timeout"]!.GetValue<int>());
        Assert.True(JsonNode.DeepEquals(expReq["headers"], actReq.Headers), $"apple token {label} headers");
        var parsed = QueryHelpers.ParseQuery(actReq.Body!);
        var actualParams = new JsonObject();
        foreach (var (k, v) in parsed)
        {
          var val = v.ToString();
          if (k == "client_secret")
          {
            VerifyEs256Jwt(ec, val);
            val = "<JWT>";
          }
          actualParams[k] = val;
        }
        Assert.True(JsonNode.DeepEquals(expReq["params"], actualParams), $"apple token {label} params expected {expReq["params"]} got {actualParams}");
      }
    }

    // 8. Verify (IOAuthVerifier) + OAuthProfile("apple") delegation
    var verifyCases = appleRef["verifyCases"]!.AsArray();
    Assert.Equal(8, verifyCases.Count);
    var appleEnvObj = new JsonObject
    {
      ["OAUTH_APPLE_CLIENT_ID"] = "com.example.app",
      ["OAUTH_APPLE_TEAM_ID"] = "TEAM123456",
      ["OAUTH_APPLE_KEY_ID"] = "KEY1234567",
      ["OAUTH_APPLE_PRIVATE_KEY"] = ecPrivatePem,
      ["APP_ORIGIN"] = "https://origin.example"
    };
    Assert.True(OAuthProfile.Supports("apple"));
    foreach (var entry in verifyCases)
    {
      var tc = entry!.AsObject();
      var label = tc["label"]!.GetValue<string>();
      var (analytics, recorder, logger) = CreateObservability();
      var cfg = BuildConfig(appleEnvObj);
      var wire = new StepWire(tc["steps"]!.AsArray());
      using var client = new HttpClient(wire);
      IOAuthVerifier api = label is "verify_email_verified_string_true" or "verify_400_invalid_grant_returns_null"
        ? new OAuthProfile("apple", cfg, client, analytics, logger)
        : new OAuthApple(cfg, client, analytics: analytics, logger: logger);
      var observed = new JsonObject();
      try
      {
        observed["result"] = await api.Verify(tc["code"]!.GetValue<string>(), null, tc["redirectUri"]?.GetValue<string>());
      }
      catch (OAuthHttpException e)
      {
        observed["error"] = e.Message;
        observed["status"] = e.Status;
      }
      Assert.True(JsonNode.DeepEquals(tc["outcome"], observed), $"apple verify {label} expected {tc["outcome"]} got {observed}");
      Assert.True(JsonNode.DeepEquals(tc["failures"], recorder.Events), $"apple verify {label} failures expected {tc["failures"]} got {recorder.Events}");
      Assert.True(JsonNode.DeepEquals(tc["logLevels"], logger.Levels), $"apple verify {label} logs expected {tc["logLevels"]} got {logger.Levels}");
      Assert.Equal(tc["requests"]!.AsArray().Count, wire.Requests.Count);
      if (observed["result"] is JsonObject resObj && resObj["oauthData"] is JsonObject oauthData)
      {
        foreach (var forbidden in new[] { "access_token", "refresh_token", "id_token", "token_type", "expires_in" })
          Assert.False(oauthData.ContainsKey(forbidden));
      }
    }
  }

  [Fact]
  public async Task PublishedMicrosoftOAuth()
  {
    var (reference, ec, _, _, _, msJwkA, nowSec) = await RunReferenceFixtures();
    using var ecHandle = ec;
    var msRef = reference["microsoft"]!.AsObject();

    // 1. Constants
    var constants = msRef["constants"]!.AsObject();
    Assert.Equal(OAuthMicrosoft.ServerName, constants["serverName"]!.GetValue<string>());
    Assert.Equal(OAuthMicrosoft.DefaultScope, constants["DEFAULT_SCOPE"]!.GetValue<string>());
    Assert.Equal(OAuthMicrosoft.GraphMeUrl, constants["GRAPH_ME_URL"]!.GetValue<string>());

    // 2. ResolveConfig
    foreach (var entry in msRef["resolveConfigCases"]!.AsArray())
    {
      var tc = entry!.AsObject();
      var cfg = BuildConfig(tc["env"]!.AsObject());
      var ov = tc["overrides"] as JsonObject;
      var overrides = ov == null ? null : new MicrosoftOAuthConfig(
        ov["tenantId"]?.GetValue<string>(),
        ov["clientId"]?.GetValue<string>(),
        ov["clientSecret"]?.GetValue<string>(),
        ov["defaultScope"]?.GetValue<string>());
      var resolved = OAuthMicrosoft.ResolveConfig(cfg, overrides);
      Assert.True(JsonNode.DeepEquals(tc["result"], ToJson(resolved)), $"ms resolveConfig {tc["label"]}");
    }

    // 3. SanitizeError
    foreach (var entry in msRef["sanitizeErrorCases"]!.AsArray())
    {
      var tc = entry!.AsObject();
      var secrets = tc["secrets"]!.AsArray().Select(s => s?.GetValue<string>()).ToArray();
      var message = tc["message"]!.GetValue<string>();
      var status = tc["status"]?.GetValue<int>();
      var safe = tc["asString"]?.GetValue<bool>() == true
        ? OAuthMicrosoft.SanitizeError((object)message, secrets)
        : OAuthMicrosoft.SanitizeError(message, status, secrets);
      var observed = new JsonObject { ["message"] = safe.Message, ["status"] = safe.Status };
      Assert.True(JsonNode.DeepEquals(tc["result"], observed), $"ms sanitizeError {tc["label"]}");
    }

    // 4. GetAuthorizationUrl
    foreach (var entry in msRef["authorizationUrls"]!.AsArray())
    {
      var tc = entry!.AsObject();
      var cfg = BuildConfig(tc["env"]!.AsObject());
      var ov = tc["overrides"] as JsonObject;
      var overrides = ov == null ? null : new MicrosoftOAuthConfig(
        ov["tenantId"]?.GetValue<string>(),
        ov["clientId"]?.GetValue<string>(),
        ov["clientSecret"]?.GetValue<string>(),
        ov["defaultScope"]?.GetValue<string>());
      using var client = new HttpClient(new FuncWire((_, _) => throw new InvalidOperationException("unexpected HTTP")));
      var prov = OAuthMicrosoft.CreateMicrosoftProvider(cfg, client, overrides);
      var p = tc["params"]!.AsObject();
      var observed = new JsonObject();
      try
      {
        observed["url"] = prov.GetAuthorizationUrl(p["state"]!.GetValue<string>(), p["redirectUri"]!.GetValue<string>(), p["scope"]?.GetValue<string>());
      }
      catch (ArgumentException e)
      {
        observed["error"] = e.Message;
      }
      Assert.True(JsonNode.DeepEquals(tc["outcome"], observed), $"ms authUrl {tc["label"]} expected {tc["outcome"]} got {observed}");
    }

    // 5. JwksUrlFor, AllowedIssuers, VerifyRs256Signature
    foreach (var entry in msRef["jwksUrlCases"]!.AsArray())
    {
      Assert.Equal(entry!["url"]!.GetValue<string>(), OAuthMicrosoft.JwksUrlFor(entry["tenantId"]!.GetValue<string>()));
    }
    foreach (var entry in msRef["allowedIssuersCases"]!.AsArray())
    {
      var actual = OAuthMicrosoft.AllowedIssuers(entry!["tenantId"]!.GetValue<string>(), entry["tokenTid"]?.GetValue<string>());
      Assert.True(JsonNode.DeepEquals(entry["result"], ToJson(actual)), $"ms allowedIssuers {entry["tenantId"]}/{entry["tokenTid"]}");
    }
    foreach (var entry in msRef["verifyRs256Cases"]!.AsArray())
    {
      var tc = entry!.AsObject();
      var j = tc["jwk"]!.AsObject();
      var jwk = new MicrosoftJwk(
        j["kty"]!.GetValue<string>(),
        j["kid"]!.GetValue<string>(),
        j["n"]!.GetValue<string>(),
        j["e"]!.GetValue<string>(),
        j["use"]?.GetValue<string>(),
        j["alg"]?.GetValue<string>(),
        null,
        j["issuer"]?.GetValue<string>());
      var actual = OAuthMicrosoft.VerifyRs256Signature(jwk, tc["signingInput"]!.GetValue<string>(), tc["signature"]!.GetValue<string>());
      Assert.Equal(tc["result"]!.GetValue<bool>(), actual);
    }

    // 6. JWKS cache: 1h TTL, 256-tenant cap, dedup + 30s cooldown, empty keys, fetch failure
    var cacheRef = msRef["jwksCacheChecks"]!.AsObject();
    {
      var jwksJson = JsonSerializer.Serialize(new
      {
        keys = new[]
        {
          new { kty = msJwkA.Kty, kid = msJwkA.Kid, n = msJwkA.N, e = msJwkA.E, alg = msJwkA.Alg, use = msJwkA.Use, issuer = msJwkA.Issuer }
        }
      });
      int calls = 0;
      using var http = new HttpClient(new FuncWire((_, _) =>
      {
        Interlocked.Increment(ref calls);
        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
          Content = new StringContent(jwksJson, Encoding.UTF8, "application/json")
        });
      }));
      var prov = OAuthMicrosoft.CreateMicrosoftProvider(new ConfigurationBuilder().Build(), http);
      long fakeMs = 1_000;
      await prov.GetJwks("common", now: () => fakeMs);
      await prov.GetJwks("common", now: () => fakeMs + 60_000);
      Assert.Equal(cacheRef["withinTtlCalls"]!.GetValue<int>(), calls);
      fakeMs += OAuthMicrosoft.JwksCacheTtlMs + 1;
      await prov.GetJwks("common", now: () => fakeMs);
      Assert.Equal(cacheRef["afterTtlCalls"]!.GetValue<int>(), calls);

      // 256-tenant cap
      prov.ClearJwksCache();
      calls = 0;
      await prov.GetJwks("first-tenant");
      for (int i = 0; i < 256; i++) await prov.GetJwks(i.ToString());
      await prov.GetJwks("255");
      Assert.Equal(cacheRef["capBeforeEvicted"]!.GetValue<int>(), calls);
      await prov.GetJwks("first-tenant");
      Assert.Equal(cacheRef["capAfterEvicted"]!.GetValue<int>(), calls);

      // Dedup + 30s rotation cooldown
      var clock = new ManualTimeProvider(DateTimeOffset.FromUnixTimeSeconds(1_700_000_000));
      var prov2 = OAuthMicrosoft.CreateMicrosoftProvider(new ConfigurationBuilder().Build(), http, clock: clock);
      calls = 0;
      await Task.WhenAll(prov2.GetJwks("common"), prov2.GetJwks("common"));
      await Task.WhenAll(prov2.GetJwks("common", refreshOnMiss: true), prov2.GetJwks("common", refreshOnMiss: true));
      await prov2.GetJwks("common", refreshOnMiss: true);
      Assert.Equal(cacheRef["dedupAndCooldownCalls"]!.GetValue<int>(), calls);
      clock.Current = clock.Current.AddMilliseconds(30_001);
      await prov2.GetJwks("common", refreshOnMiss: true);
      Assert.Equal(3, calls);

      // Empty keys
      var (emptyAnalytics, emptyRec, _) = CreateObservability();
      using var emptyHttp = new HttpClient(new FuncWire((_, _) =>
        Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
          Content = new StringContent("{}", Encoding.UTF8, "application/json")
        })));
      var emptyProv = OAuthMicrosoft.CreateMicrosoftProvider(new ConfigurationBuilder().Build(), emptyHttp, analytics: emptyAnalytics);
      var emptyKeys = await emptyProv.GetJwks("common");
      Assert.Empty(emptyKeys);
      Assert.True(JsonNode.DeepEquals(cacheRef["emptyFailures"], emptyRec.Events));

      // Fetch failure + concurrent in-flight dedup
      var (failAnalytics, failRec, _) = CreateObservability();
      var failGate = new TaskCompletionSource<HttpResponseMessage>();
      int failCalls = 0;
      using var failHttp = new HttpClient(new FuncWire((_, _) =>
      {
        Interlocked.Increment(ref failCalls);
        return failGate.Task;
      }));
      var failProv = OAuthMicrosoft.CreateMicrosoftProvider(new ConfigurationBuilder().Build(), failHttp, analytics: failAnalytics);
      var ft1 = failProv.GetJwks("common");
      var ft2 = failProv.GetJwks("common");
      failGate.SetException(new HttpRequestException("upstream network fail"));
      var ex = await Assert.ThrowsAsync<SigningKeyRequestError>(() => ft1);
      var ex2 = await Assert.ThrowsAsync<SigningKeyRequestError>(() => ft2);
      Assert.Equal(1, failCalls);
      Assert.Same(ex, ex2);
      Assert.Equal(cacheRef["failureError"]!.GetValue<string>(), ex.Message);
      Assert.True(JsonNode.DeepEquals(cacheRef["failureEvents"], failRec.Events));
    }

    // 7. ExchangeCodeForTokens & RefreshAccessToken
    var tokenCases = msRef["tokenCases"]!.AsArray();
    Assert.Equal(10, tokenCases.Count);
    foreach (var entry in tokenCases)
    {
      var tc = entry!.AsObject();
      var label = tc["label"]!.GetValue<string>();
      var (analytics, recorder, logger) = CreateObservability();
      var cfg = BuildConfig(tc["env"]!.AsObject());
      var wire = new StepWire(new JsonArray(tc["step"]!.DeepClone()));
      using var client = new HttpClient(wire);
      var prov = OAuthMicrosoft.CreateMicrosoftProvider(cfg, client, analytics: analytics, logger: logger);
      var args = tc["args"]!.AsArray();
      var observed = new JsonObject();
      try
      {
        var result = tc["op"]!.GetValue<string>() == "exchange"
          ? await prov.ExchangeCodeForTokens(args[0]!.GetValue<string>(), args[1]!.GetValue<string>(), args[2]?.GetValue<string>())
          : await prov.RefreshAccessToken(args[0]!.GetValue<string>());
        observed["result"] = ToJson(result);
      }
      catch (MicrosoftOAuthCodeRejectedError e)
      {
        observed["error"] = e.Message;
        observed["status"] = null;
        observed["codeRejected"] = true;
      }
      catch (OAuthHttpException e)
      {
        observed["error"] = e.Message;
        observed["status"] = e.Status;
        observed["codeRejected"] = false;
      }
      Assert.True(JsonNode.DeepEquals(tc["outcome"], observed), $"ms token {label} expected {tc["outcome"]} got {observed}");
      Assert.True(JsonNode.DeepEquals(tc["failures"], recorder.Events), $"ms token {label} failures expected {tc["failures"]} got {recorder.Events}");
      Assert.True(JsonNode.DeepEquals(tc["logLevels"], logger.Levels), $"ms token {label} logs expected {tc["logLevels"]} got {logger.Levels}");
      var expReqs = tc["requests"]!.AsArray();
      Assert.Equal(expReqs.Count, wire.Requests.Count);
      for (int i = 0; i < expReqs.Count; i++)
      {
        var expReq = expReqs[i]!.AsObject();
        Assert.Equal(expReq["url"]!.GetValue<string>(), wire.Requests[i].Url);
        Assert.Equal(expReq["body"]!.GetValue<string>(), wire.Requests[i].Body);
        Assert.True(JsonNode.DeepEquals(expReq["headers"], wire.Requests[i].Headers));
      }
    }

    // 8. GetUserInfo
    var userInfoCases = msRef["userInfoCases"]!.AsArray();
    Assert.Equal(6, userInfoCases.Count);
    var msBaseEnv = new JsonObject
    {
      ["OAUTH_MICROSOFT_CLIENT_ID"] = "test-ms-client-id",
      ["OAUTH_MICROSOFT_CLIENT_SECRET"] = "super&secret+shhh",
      ["APP_ORIGIN"] = "https://origin.example"
    };
    foreach (var entry in userInfoCases)
    {
      var tc = entry!.AsObject();
      var label = tc["label"]!.GetValue<string>();
      var (analytics, recorder, logger) = CreateObservability();
      var wire = new StepWire(new JsonArray(tc["step"]!.DeepClone()));
      using var client = new HttpClient(wire);
      var prov = OAuthMicrosoft.CreateMicrosoftProvider(BuildConfig(msBaseEnv), client, analytics: analytics, logger: logger);
      var observed = new JsonObject();
      try
      {
        observed["result"] = ToJson(await prov.GetUserInfo(tc["accessToken"]!.GetValue<string>()));
      }
      catch (OAuthHttpException e)
      {
        observed["error"] = e.Message;
        observed["status"] = e.Status;
      }
      Assert.True(JsonNode.DeepEquals(tc["outcome"], observed), $"ms userInfo {label} expected {tc["outcome"]} got {observed}");
      Assert.True(JsonNode.DeepEquals(tc["failures"], recorder.Events), $"ms userInfo {label} failures expected {tc["failures"]} got {recorder.Events}");
      Assert.True(JsonNode.DeepEquals(tc["logLevels"], logger.Levels), $"ms userInfo {label} logs expected {tc["logLevels"]} got {logger.Levels}");
      Assert.Equal(tc["requests"]!.AsArray().Count, wire.Requests.Count);
    }

    // 9. VerifyMicrosoftIdToken & provider.VerifyIdToken
    var idTokenCases = msRef["idTokenCases"]!.AsArray();
    Assert.Equal(23, idTokenCases.Count);
    foreach (var entry in idTokenCases)
    {
      var tc = entry!.AsObject();
      var label = tc["label"]!.GetValue<string>();
      var (analytics, recorder, _) = CreateObservability();
      var wire = new StepWire(tc["jwksSteps"]!.AsArray());
      using var client = new HttpClient(wire);
      var prov = OAuthMicrosoft.CreateMicrosoftProvider(BuildConfig(msBaseEnv), client, analytics: analytics);
      bool refreshOnMiss = tc["refreshOnMiss"]?.GetValue<bool>() ?? true;
      var observed = new JsonObject();
      try
      {
        var claims = await prov.VerifyMicrosoftIdToken(
          tc["token"]!.GetValue<string>(),
          tc["tenantId"]!.GetValue<string>(),
          tc["audience"]!.GetValue<string>(),
          () => nowSec,
          refreshOnMiss);
        observed["claims"] = ToJson(claims);
      }
      catch (Exception e)
      {
        observed["error"] = e.Message;
      }
      Assert.True(JsonNode.DeepEquals(tc["outcome"], observed), $"ms idToken {label} expected {tc["outcome"]} got {observed}");
      Assert.Equal(tc["httpCalls"]!.GetValue<int>(), wire.Requests.Count);
      Assert.True(JsonNode.DeepEquals(tc["failures"], recorder.Events), $"ms idToken {label} failures expected {tc["failures"]} got {recorder.Events}");
    }

    // provider.VerifyIdToken end-to-end redaction + logging
    {
      var (analytics, recorder, logger) = CreateObservability();
      var validToken = idTokenCases[0]!["token"]!.GetValue<string>();
      using var failClient = new HttpClient(new FuncWire((_, _) =>
        Task.FromException<HttpResponseMessage>(new HttpRequestException("JWKS failed super&secret+shhh"))));
      var prov = OAuthMicrosoft.CreateMicrosoftProvider(BuildConfig(msBaseEnv), failClient, analytics: analytics, logger: logger);
      var ex = await Assert.ThrowsAsync<OAuthHttpException>(() => prov.VerifyIdToken(validToken));
      Assert.Equal("Signing key request failed", ex.Message);
      Assert.Single(recorder.Events);
      Assert.Equal("getJwks", recorder.Events[0]!["properties"]!["operation"]!.GetValue<string>());
      Assert.Equal(new[] { "error" }, logger.Levels.Select(x => x!.GetValue<string>()).ToArray());
    }

    // 10. Verify (IOAuthVerifier) + OAuthProfile("microsoft") delegation
    var verifyCases = msRef["verifyCases"]!.AsArray();
    Assert.Equal(5, verifyCases.Count);
    Assert.True(OAuthProfile.Supports("microsoft"));
    foreach (var entry in verifyCases)
    {
      var tc = entry!.AsObject();
      var label = tc["label"]!.GetValue<string>();
      var (analytics, recorder, logger) = CreateObservability();
      var cfg = BuildConfig(msBaseEnv);
      var wire = new StepWire(tc["steps"]!.AsArray());
      using var client = new HttpClient(wire);
      IOAuthVerifier api = label is "verify_happy" or "verify_400_invalid_grant_returns_null"
        ? new OAuthProfile("microsoft", cfg, client, analytics, logger)
        : OAuthMicrosoft.CreateMicrosoftProvider(cfg, client, analytics: analytics, logger: logger);
      var observed = new JsonObject();
      try
      {
        observed["result"] = await api.Verify(tc["code"]!.GetValue<string>(), tc["verifier"]?.GetValue<string>(), tc["redirectUri"]?.GetValue<string>());
      }
      catch (OAuthHttpException e)
      {
        observed["error"] = e.Message;
        observed["status"] = e.Status;
      }
      Assert.True(JsonNode.DeepEquals(tc["outcome"], observed), $"ms verify {label} expected {tc["outcome"]} got {observed}");
      Assert.True(JsonNode.DeepEquals(tc["failures"], recorder.Events), $"ms verify {label} failures expected {tc["failures"]} got {recorder.Events}");
      Assert.True(JsonNode.DeepEquals(tc["logLevels"], logger.Levels), $"ms verify {label} logs expected {tc["logLevels"]} got {logger.Levels}");
      Assert.Equal(tc["requests"]!.AsArray().Count, wire.Requests.Count);
    }
  }
}
