using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Configuration;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record AppleAuthorizationUrlOptions(
  string State,
  string RedirectUri,
  string? Scope = null,
  string? Nonce = null,
  string? ResponseMode = null);

public sealed record AppleClientSecretInput(
  string TeamId,
  string ClientId,
  string KeyId,
  string PrivateKey,
  double? LifetimeSeconds = null);

public sealed record AppleJwk(
  string Kty,
  string Kid,
  string N,
  string E,
  string? Use = null,
  string? Alg = null);

public sealed record AppleTokenResponse(
  [property: JsonPropertyName("access_token")] string AccessToken,
  [property: JsonPropertyName("expires_in")] double? ExpiresIn = null,
  [property: JsonPropertyName("id_token")] string? IdToken = null,
  [property: JsonPropertyName("refresh_token")] string? RefreshToken = null,
  [property: JsonPropertyName("token_type")] string? TokenType = null);

public sealed record AppleIdTokenClaims(
  string Iss,
  string Aud,
  string Sub,
  double Iat,
  double Exp,
  string? Nonce = null,
  bool? NonceSupported = null,
  string? Email = null,
  JsonNode? EmailVerified = null,
  JsonNode? IsPrivateEmail = null,
  double? RealUserStatus = null,
  JsonObject? Raw = null);

public sealed class OAuthApple(
  IConfiguration config,
  HttpClient http,
  TimeProvider? clock = null,
  AnalyticsApi? analytics = null,
  ILogSink? logger = null) : IOAuthVerifier, IOAuthAuthorization
{
  public const string ServerName = "apple";
  public const string AuthorizationUrl = "https://appleid.apple.com/auth/authorize";
  public const string DefaultScope = "name email";
  public const string TokenUrl = "https://appleid.apple.com/auth/token";
  public const string JwksUrl = "https://appleid.apple.com/auth/keys";
  public const string IdTokenIssuer = "https://appleid.apple.com";
  public const int ClientSecretMaxLifetimeSeconds = 15777000;
  public const int ClientSecretDefaultLifetimeSeconds = 300;
  public const int JwksCacheTtlMs = 60 * 60 * 1000;
  private const int RotationCooldownMs = 30_000;
  private static readonly Regex NameOrEmailScope = new(@"\b(name|email)\b", RegexOptions.Compiled);

  private sealed record CachedJwks(long ExpiresAt, IReadOnlyDictionary<string, AppleJwk> KeysByKid);
  private readonly object jwksGate = new();
  private CachedJwks? cache;
  private Task<IReadOnlyDictionary<string, AppleJwk>>? pending;
  private long nextRotationCheck;

  public string GetAuthorizationUrl(AppleAuthorizationUrlOptions options)
  {
    var clientId = config["OAUTH_APPLE_CLIENT_ID"];
    if (string.IsNullOrEmpty(clientId))
      throw new InvalidOperationException("OAUTH_APPLE_CLIENT_ID is not configured.");
    if (string.IsNullOrWhiteSpace(options.State))
      throw new ArgumentException("getAuthorizationUrl requires a non-empty 'state'.");
    if (string.IsNullOrEmpty(options.RedirectUri))
      throw new ArgumentException("getAuthorizationUrl requires a non-empty 'redirectUri'.");

    var scope = options.Scope ?? DefaultScope;
    var effectiveResponseMode = options.ResponseMode ?? (NameOrEmailScope.IsMatch(scope) ? "form_post" : "query");
    List<KeyValuePair<string, string?>> fields =
    [
      new("client_id", clientId),
      new("redirect_uri", options.RedirectUri),
      new("response_type", "code id_token"),
      new("response_mode", effectiveResponseMode),
      new("scope", scope),
      new("state", options.State)
    ];
    if (!string.IsNullOrEmpty(options.Nonce)) fields.Add(new("nonce", options.Nonce));
    return $"{AuthorizationUrl}?{OAuthProfile.FormEncode(fields, includeEmpty: true)}";
  }

  public string? GetAuthorizeUrl(string state, string? redirectUri = null, string? codeChallenge = null, string? codeChallengeMethod = null) =>
    new OAuthAuthorization(ServerName, config).GetAuthorizeUrl(state, redirectUri, codeChallenge, codeChallengeMethod);

  public static string CreateAppleClientSecret(AppleClientSecretInput input, TimeProvider? clock = null)
  {
    if (string.IsNullOrEmpty(input.TeamId) || string.IsNullOrEmpty(input.ClientId) ||
        string.IsNullOrEmpty(input.KeyId) || string.IsNullOrEmpty(input.PrivateKey))
    {
      throw new ArgumentException("Apple client secret requires teamId, clientId, keyId, and privateKey.");
    }

    var lifetime = input.LifetimeSeconds ?? ClientSecretDefaultLifetimeSeconds;
    if (!double.IsFinite(lifetime) || !double.IsInteger(lifetime) || lifetime <= 0 || lifetime > ClientSecretMaxLifetimeSeconds)
    {
      throw new ArgumentException($"Apple client secret lifetimeSeconds must be > 0 and <= {ClientSecretMaxLifetimeSeconds}.");
    }

    var pem = input.PrivateKey.Contains("\\n", StringComparison.Ordinal)
      ? input.PrivateKey.Replace("\\n", "\n", StringComparison.Ordinal)
      : input.PrivateKey;
    var issuedAt = (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeSeconds();
    var expiresAt = issuedAt + (long)lifetime;

    try
    {
      using var ecdsa = ECDsa.Create();
      ecdsa.ImportFromPem(pem);
      if (ecdsa.KeySize != 256) throw new CryptographicException("ES256 requires a P-256 EC key.");

      var headerJson = JsonSerializer.Serialize(new { alg = "ES256", typ = "JWT", kid = input.KeyId });
      var payloadJson = JsonSerializer.Serialize(new
      {
        iss = input.TeamId,
        iat = issuedAt,
        exp = expiresAt,
        aud = IdTokenIssuer,
        sub = input.ClientId
      });
      var headerSeg = WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(headerJson));
      var payloadSeg = WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(payloadJson));
      var signingInput = $"{headerSeg}.{payloadSeg}";
      var signature = ecdsa.SignData(
        Encoding.ASCII.GetBytes(signingInput),
        HashAlgorithmName.SHA256,
        DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
      return $"{signingInput}.{WebEncoders.Base64UrlEncode(signature)}";
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException("Failed to sign Apple client-secret JWT.", ex);
    }
  }

  public static string JwkToPem(AppleJwk jwk)
  {
    if (!string.Equals(jwk.Kty, "RSA", StringComparison.Ordinal))
      throw new ArgumentException($"Unsupported JWK key type '{jwk.Kty}'.");
    if (string.IsNullOrEmpty(jwk.N) || string.IsNullOrEmpty(jwk.E))
      throw new ArgumentException("RSA JWK requires modulus 'n' and exponent 'e'.");
    using var rsa = RSA.Create();
    rsa.ImportParameters(new RSAParameters
    {
      Modulus = OAuthProfile.DecodeBase64Url(jwk.N),
      Exponent = OAuthProfile.DecodeBase64Url(jwk.E)
    });
    return rsa.ExportSubjectPublicKeyInfoPem() + "\n";
  }

  public void ResetJwksCache()
  {
    lock (jwksGate)
    {
      cache = null;
      nextRotationCheck = 0;
    }
  }

  public Task<IReadOnlyDictionary<string, AppleJwk>> GetAppleJwks(bool refreshOnMiss = false)
  {
    var now = (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds();
    TaskCompletionSource<IReadOnlyDictionary<string, AppleJwk>> tcs;
    lock (jwksGate)
    {
      if (pending != null) return pending;
      if (cache != null && cache.ExpiresAt > now && (!refreshOnMiss || now < nextRotationCheck))
        return Task.FromResult(cache.KeysByKid);
      if (refreshOnMiss) nextRotationCheck = now + RotationCooldownMs;
      tcs = new TaskCompletionSource<IReadOnlyDictionary<string, AppleJwk>>(TaskCreationOptions.RunContinuationsAsynchronously);
      pending = tcs.Task;
    }
    _ = RunFetchKeys(now, tcs);
    return tcs.Task;
  }

  private async Task RunFetchKeys(long now, TaskCompletionSource<IReadOnlyDictionary<string, AppleJwk>> tcs)
  {
    try
    {
      var keysByKid = await FetchKeys();
      lock (jwksGate)
      {
        cache = new CachedJwks(now + JwksCacheTtlMs, keysByKid);
        pending = null;
      }
      tcs.SetResult(keysByKid);
    }
    catch (Exception)
    {
      var error = new SigningKeyRequestError("Signing key request failed");
      await OAuthTelemetry.Track(analytics, "oauth-apple", "getJwks", "Error", error.Message);
      lock (jwksGate) pending = null;
      tcs.SetException(error);
    }
  }

  private async Task<IReadOnlyDictionary<string, AppleJwk>> FetchKeys()
  {
    var raw = await OAuthProfile.SendJson(http, JwksUrl, authorization: null);
    var keysByKid = new Dictionary<string, AppleJwk>(StringComparer.Ordinal);
    var keysArray = raw is JsonObject obj ? obj["keys"] as JsonArray : null;
    if (keysArray == null || keysArray.Count == 0)
    {
      await OAuthTelemetry.Track(analytics, "oauth-apple", "getJwks", "Error", "Signing key response has no keys");
      return keysByKid;
    }
    foreach (var item in keysArray.OfType<JsonObject>())
    {
      var kid = StringField(item["kid"]);
      if (string.IsNullOrEmpty(kid)) continue;
      keysByKid[kid] = new AppleJwk(
        StringField(item["kty"]) ?? "",
        kid,
        StringField(item["n"]) ?? "",
        StringField(item["e"]) ?? "",
        StringField(item["use"]),
        StringField(item["alg"]));
    }
    return keysByKid;
  }

  public async Task<AppleIdTokenClaims> VerifyIdToken(string idToken)
  {
    try
    {
      return await VerifyClaims(idToken);
    }
    catch (Exception error)
    {
      if (error is not SigningKeyRequestError)
        await OAuthTelemetry.Track(analytics, "oauth-apple", "verifyIdToken", "Error", "ID token validation failed");
      throw;
    }
  }

  public Task<AppleIdTokenClaims> GetUserInfo(string idToken) => VerifyIdToken(idToken);

  private async Task<AppleIdTokenClaims> VerifyClaims(string idToken)
  {
    if (string.IsNullOrEmpty(idToken))
      throw new InvalidOperationException("verifyIdToken requires a non-empty idToken.");

    var audience = config["OAUTH_APPLE_CLIENT_ID"];
    if (string.IsNullOrEmpty(audience))
      throw new InvalidOperationException("OAUTH_APPLE_CLIENT_ID is not configured.");

    var segments = idToken.Split('.');
    if (segments.Length != 3 || string.IsNullOrEmpty(segments[0]) || string.IsNullOrEmpty(segments[1]))
      throw new InvalidOperationException("Invalid Apple ID token: unable to decode header.");

    JsonObject header;
    JsonObject payload;
    try
    {
      header = JsonNode.Parse(OAuthProfile.DecodeBase64Url(segments[0])) as JsonObject
        ?? throw new InvalidOperationException("Invalid Apple ID token: unable to decode header.");
      payload = JsonNode.Parse(OAuthProfile.DecodeBase64Url(segments[1])) as JsonObject
        ?? throw new InvalidOperationException("Invalid Apple ID token: unable to decode header.");
    }
    catch (Exception)
    {
      throw new InvalidOperationException("Invalid Apple ID token: unable to decode header.");
    }

    var kid = StringField(header["kid"]);
    if (string.IsNullOrEmpty(kid))
      throw new InvalidOperationException("Invalid Apple ID token: missing 'kid' header.");

    var alg = StringField(header["alg"]);
    if (alg != "RS256")
      throw new InvalidOperationException($"Invalid Apple ID token: unexpected alg '{alg ?? "undefined"}'.");

    var keys = await GetAppleJwks();
    if (!keys.TryGetValue(kid, out var jwk))
    {
      keys = await GetAppleJwks(refreshOnMiss: true);
      keys.TryGetValue(kid, out jwk);
    }
    if (jwk == null)
      throw new InvalidOperationException("Apple JWKS does not contain a key for kid in the token.");

    if (jwk.Kty != "RSA" ||
        (jwk.Alg != null && jwk.Alg != "RS256") ||
        (jwk.Use != null && jwk.Use != "sig"))
    {
      throw new InvalidOperationException("Invalid Apple signing key");
    }

    var pem = JwkToPem(jwk);
    if (string.IsNullOrEmpty(segments[2]))
      throw new InvalidOperationException("jwt signature is required");

    bool validSignature;
    try
    {
      using var rsa = RSA.Create();
      rsa.ImportFromPem(pem);
      var sigBytes = OAuthProfile.DecodeBase64Url(segments[2]);
      validSignature = rsa.VerifyData(
        Encoding.UTF8.GetBytes($"{segments[0]}.{segments[1]}"),
        sigBytes,
        HashAlgorithmName.SHA256,
        RSASignaturePadding.Pkcs1);
    }
    catch (Exception)
    {
      validSignature = false;
    }
    if (!validSignature)
      throw new InvalidOperationException("invalid signature");

    var now = (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeSeconds();
    if (payload.TryGetPropertyValue("nbf", out var nbfNode))
    {
      var nbf = NumberField(nbfNode);
      if (nbf == null) throw new InvalidOperationException("invalid nbf value");
      if (now < nbf.Value) throw new InvalidOperationException("jwt not active");
    }
    if (payload.TryGetPropertyValue("exp", out var expNode))
    {
      var expVal = NumberField(expNode);
      if (expVal == null) throw new InvalidOperationException("invalid exp value");
      if (now >= expVal.Value) throw new InvalidOperationException("jwt expired");
    }

    var audNode = payload["aud"];
    bool audValid = audNode switch
    {
      JsonValue v when v.GetValueKind() == JsonValueKind.String => v.GetValue<string>() == audience,
      JsonArray arr => arr.Any(x => x?.GetValueKind() == JsonValueKind.String && x.GetValue<string>() == audience),
      _ => false
    };
    if (!audValid)
      throw new InvalidOperationException($"jwt audience invalid. expected: {audience}");

    var iss = StringField(payload["iss"]);
    if (iss != IdTokenIssuer)
      throw new InvalidOperationException($"jwt issuer invalid. expected: {IdTokenIssuer}");

    var sub = StringField(payload["sub"]);
    if (string.IsNullOrWhiteSpace(sub))
      throw new InvalidOperationException("Invalid Apple ID token: payload missing 'sub'.");

    var exp = NumberField(payload["exp"]);
    var iat = NumberField(payload["iat"]);
    if (exp == null || iat == null)
      throw new InvalidOperationException("Invalid Apple ID token: missing expiration or issuance time");

    return new AppleIdTokenClaims(
      iss,
      audience,
      sub,
      iat.Value,
      exp.Value,
      StringField(payload["nonce"]),
      payload["nonce_supported"]?.GetValueKind() switch
      {
        JsonValueKind.True => true,
        JsonValueKind.False => false,
        _ => null
      },
      payload["email"]?.GetValueKind() == JsonValueKind.String ? payload["email"]!.GetValue<string>() : null,
      payload["email_verified"]?.DeepClone(),
      payload["is_private_email"]?.DeepClone(),
      NumberField(payload["real_user_status"]),
      payload.DeepClone().AsObject());
  }

  public Task<AppleTokenResponse> ExchangeCodeForTokens(string code, string? redirectUri = null) =>
    RequestTokens("exchangeCodeForTokens",
    [
      new("code", code),
      new("grant_type", "authorization_code"),
      new("redirect_uri", !string.IsNullOrEmpty(redirectUri) ? redirectUri : (config["APP_ORIGIN"] ?? ""))
    ],
    code);

  public Task<AppleTokenResponse> RefreshAccessToken(string refreshToken) =>
    RequestTokens("refreshAccessToken",
    [
      new("grant_type", "refresh_token"),
      new("refresh_token", refreshToken)
    ],
    refreshToken);

  private string RequireEnv(string envName)
  {
    var value = config[envName];
    if (string.IsNullOrEmpty(value)) throw new InvalidOperationException($"{envName} is not configured.");
    return value;
  }

  private async Task<AppleTokenResponse> RequestTokens(string operation, List<KeyValuePair<string, string?>> grant, string grantCredential)
  {
    List<string?> credentials = [];
    var failureName = "OAuthConfigurationError";
    try
    {
      var clientId = RequireEnv("OAUTH_APPLE_CLIENT_ID");
      var clientSecret = CreateAppleClientSecret(new AppleClientSecretInput(
        RequireEnv("OAUTH_APPLE_TEAM_ID"),
        clientId,
        RequireEnv("OAUTH_APPLE_KEY_ID"),
        RequireEnv("OAUTH_APPLE_PRIVATE_KEY")), clock);
      credentials.Add(clientSecret);
      credentials.Add(grantCredential);

      List<KeyValuePair<string, string?>> fields =
      [
        new("client_id", clientId),
        new("client_secret", clientSecret)
      ];
      fields.AddRange(grant);
      var body = OAuthProfile.FormEncode(fields, includeEmpty: true);

      failureName = "OAuthTransportError";
      var raw = await OAuthProfile.SendJson(http, TokenUrl, authorization: null, body: body);

      failureName = "OAuthResponseError";
      if (raw is not JsonObject data)
        throw new InvalidOperationException("Apple token response is missing credentials");
      var accessToken = StringField(data["access_token"]);
      var idToken = StringField(data["id_token"]);
      if (string.IsNullOrEmpty(accessToken) || (operation == "exchangeCodeForTokens" && string.IsNullOrEmpty(idToken)))
        throw new InvalidOperationException("Apple token response is missing credentials");

      return new AppleTokenResponse(
        accessToken,
        NumberField(data["expires_in"]),
        idToken,
        StringField(data["refresh_token"]),
        StringField(data["token_type"]));
    }
    catch (Exception error)
    {
      var safe = OAuthProfile.SanitizeError(error, credentials.ToArray());
      bool rejected = error is OAuthResponseHttpException { Status: 400 } httpErr &&
        httpErr.Data is JsonObject errObj &&
        StringField(errObj["error"]) == "invalid_grant";
      await OAuthTelemetry.Track(analytics, "oauth-apple", operation, rejected ? "OAuthGrantRejected" : failureName, "Apple token request failed");
      if (operation == "exchangeCodeForTokens" && rejected)
        throw new OAuthHttpException(safe.Message, 400, "invalid_grant");
      throw safe;
    }
  }

  public async Task<JsonObject?> Verify(string code, string? verifier = null, string? redirectUri = null)
  {
    try
    {
      var tokens = await ExchangeCodeForTokens(code, redirectUri);
      var claims = await VerifyIdToken(tokens.IdToken!);
      var raw = claims.Raw!;
      string? email = raw["email"]?.GetValueKind() == JsonValueKind.String ? raw["email"]!.GetValue<string>() : null;
      var oauthId = claims.Sub;
      bool emailVerified = email != null && raw["email_verified"] is JsonValue ev &&
        (ev.GetValueKind() == JsonValueKind.True || (ev.GetValueKind() == JsonValueKind.String && ev.GetValue<string>() == "true"));

      var result = new JsonObject
      {
        ["username"] = (string.IsNullOrEmpty(email) ? oauthId : email) + "@" + ServerName,
        ["emailVerified"] = emailVerified,
        ["oauthServer"] = ServerName,
        ["oauthId"] = oauthId,
        ["oauthData"] = raw.DeepClone()
      };
      if (email != null) result["email"] = email;
      return result;
    }
    catch (Exception error)
    {
      if (error is OAuthHttpException { Status: 400, ProviderError: "invalid_grant" })
      {
        logger?.Write(Severity.Warn, "Apple OAuth code exchange rejected", new { error = "invalid_grant" });
        return null;
      }
      var safe = OAuthProfile.SanitizeError(error, code);
      logger?.Write(Severity.Error, "Apple OAuth verify error:", safe.Message);
      throw safe;
    }
  }

  private static string? StringField(JsonNode? node) =>
    node?.GetValueKind() == JsonValueKind.String ? node!.GetValue<string>() : null;

  private static double? NumberField(JsonNode? node) =>
    node?.GetValueKind() == JsonValueKind.Number && node!.Deserialize<double>() is var value && double.IsFinite(value)
      ? value
      : null;
}
