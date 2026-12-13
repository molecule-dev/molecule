using Microsoft.Extensions.Configuration;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record MicrosoftOAuthConfig(
  string? TenantId = null,
  string? ClientId = null,
  string? ClientSecret = null,
  string? DefaultScope = null);

public sealed record ResolvedMicrosoftConfig(
  string TenantId,
  string ClientId,
  string ClientSecret,
  string DefaultScope);

public sealed record MicrosoftTokenSet(
  string AccessToken,
  string TokenType,
  string? IdToken = null,
  string? RefreshToken = null,
  double? ExpiresIn = null,
  string? Scope = null);

public sealed record MicrosoftUserInfo(
  string Id,
  string? Email = null,
  string? Name = null,
  string? Picture = null);

public sealed record MicrosoftJwk(
  string Kty,
  string Kid,
  string N,
  string E,
  string? Use = null,
  string? Alg = null,
  string[]? X5c = null,
  string? Issuer = null);

public sealed record MicrosoftIdTokenClaims(
  string Sub,
  string Iss,
  string Aud,
  double Exp,
  double Iat,
  string? Email = null,
  [property: JsonPropertyName("preferred_username")] string? PreferredUsername = null,
  string? Name = null,
  string? Tid = null,
  string? Oid = null,
  JsonObject? Claims = null);

public sealed class MicrosoftOAuthCodeRejectedError(string message) : InvalidOperationException(message);

public sealed class OAuthMicrosoft(
  IConfiguration config,
  HttpClient http,
  MicrosoftOAuthConfig? overrides = null,
  TimeProvider? clock = null,
  AnalyticsApi? analytics = null,
  ILogSink? logger = null) : IOAuthVerifier, IOAuthAuthorization
{
  public const string ServerName = "microsoft";
  public const string DefaultScope = "openid email profile User.Read";
  public const string GraphMeUrl = "https://graph.microsoft.com/v1.0/me";
  public const string PersonalTenantId = "9188040d-6c67-4c5b-b112-36a304b66dad";
  public const int JwksCacheTtlMs = 60 * 60 * 1000;
  public const int MaxCachedTenants = 256;
  public const int RotationCooldownMs = 30_000;

  private static readonly Regex TenantGuidPattern = new("^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$", RegexOptions.IgnoreCase | RegexOptions.Compiled);

  private sealed class InvalidOAuthResponseException(string message) : Exception(message);

  private sealed class CacheEntry
  {
    public long ExpiresAt;
    public long NextRotationCheck;
    public IReadOnlyList<MicrosoftJwk> Keys = [];
    public Task<IReadOnlyList<MicrosoftJwk>>? Pending;
  }

  private readonly object jwksGate = new();
  private readonly OrderedDictionary<string, CacheEntry> jwksCache = new(StringComparer.Ordinal);

  public static OAuthMicrosoft CreateMicrosoftProvider(
    IConfiguration config,
    HttpClient http,
    MicrosoftOAuthConfig? overrides = null,
    TimeProvider? clock = null,
    AnalyticsApi? analytics = null,
    ILogSink? logger = null) =>
    new(config, http, overrides, clock, analytics, logger);

  private static string NonEmpty(params string?[] values) =>
    values.FirstOrDefault(v => !string.IsNullOrEmpty(v)) ?? "";

  public static ResolvedMicrosoftConfig ResolveConfig(IConfiguration config, MicrosoftOAuthConfig? overrides = null) => new(
    TenantId: NonEmpty(overrides?.TenantId, config["OAUTH_MICROSOFT_TENANT_ID"], "common"),
    ClientId: NonEmpty(overrides?.ClientId, config["OAUTH_MICROSOFT_CLIENT_ID"]),
    ClientSecret: NonEmpty(overrides?.ClientSecret, config["OAUTH_MICROSOFT_CLIENT_SECRET"]),
    DefaultScope: NonEmpty(overrides?.DefaultScope, DefaultScope));

  public ResolvedMicrosoftConfig ResolveConfig() => ResolveConfig(config, overrides);

  public static OAuthHttpException SanitizeError(object? error, params string?[] secrets) =>
    OAuthProfile.SanitizeError(error, secrets);

  public static OAuthHttpException SanitizeError(string message, int? status, params string?[] secrets) =>
    OAuthProfile.SanitizeError(message, status, secrets);

  private static string TokenEndpointFor(string tenantId) =>
    $"https://login.microsoftonline.com/{NativeHttpProvider.Encode(tenantId)}/oauth2/v2.0/token";

  private static string AuthorizeEndpointFor(string tenantId) =>
    $"https://login.microsoftonline.com/{NativeHttpProvider.Encode(tenantId)}/oauth2/v2.0/authorize";

  public static string JwksUrlFor(string tenantId) =>
    $"https://login.microsoftonline.com/{NativeHttpProvider.Encode(tenantId)}/discovery/v2.0/keys";

  public string GetAuthorizationUrl(string state, string redirectUri, string? scope = null)
  {
    if (string.IsNullOrWhiteSpace(state)) throw new ArgumentException("OAuth state is required");
    var cfg = ResolveConfig();
    List<KeyValuePair<string, string?>> fields =
    [
      new("client_id", cfg.ClientId),
      new("response_type", "code"),
      new("redirect_uri", redirectUri),
      new("response_mode", "query"),
      new("scope", string.IsNullOrEmpty(scope) ? cfg.DefaultScope : scope),
      new("state", state)
    ];
    return $"{AuthorizeEndpointFor(cfg.TenantId)}?{OAuthProfile.FormEncode(fields, includeEmpty: true)}";
  }

  public string? GetAuthorizeUrl(string state, string? redirectUri = null, string? codeChallenge = null, string? codeChallengeMethod = null)
  {
    var cfg = ResolveConfig();
    if (string.IsNullOrEmpty(cfg.ClientId)) return null;
    if (string.IsNullOrWhiteSpace(state)) throw new ArgumentException("OAuth state is required");
    var uri = new Uri(AuthorizeEndpointFor(cfg.TenantId));
    Dictionary<string, string> fields = new()
    {
      ["client_id"] = cfg.ClientId,
      ["response_type"] = "code"
    };
    if (!string.IsNullOrEmpty(redirectUri)) fields["redirect_uri"] = redirectUri;
    fields["response_mode"] = "query";
    fields["scope"] = cfg.DefaultScope;
    fields["state"] = state;
    if (!string.IsNullOrEmpty(codeChallenge))
    {
      fields["code_challenge"] = codeChallenge;
      fields["code_challenge_method"] = codeChallengeMethod ?? "S256";
    }
    return OAuthClient.WithQuery(uri, fields);
  }

  private static bool IsInvalidGrantRejection(Exception error) =>
    error is OAuthResponseHttpException { Status: 400, Data: JsonObject obj } &&
    StringField(obj["error"]) == "invalid_grant";

  private Task ReportRequestFailure(string operation, Exception error)
  {
    var errorName = operation != "getUserInfo" && IsInvalidGrantRejection(error)
      ? "OAuthGrantRejected"
      : error is InvalidOAuthResponseException ? "OAuthResponseError" : "OAuthTransportError";
    return OAuthTelemetry.Track(analytics, "oauth-microsoft", operation, errorName, "Microsoft OAuth request failed");
  }

  private static MicrosoftTokenSet NormalizeTokenResponse(JsonNode? raw)
  {
    var data = raw as JsonObject;
    var accessToken = StringField(data?["access_token"]);
    if (!OAuthProfile.IsPrintableAsciiToken(accessToken))
      throw new InvalidOAuthResponseException("Microsoft OAuth token response missing access_token");
    var tokenType = StringField(data?["token_type"]);
    return new MicrosoftTokenSet(
      AccessToken: accessToken!,
      TokenType: string.IsNullOrEmpty(tokenType) ? "Bearer" : tokenType,
      IdToken: StringField(data?["id_token"]),
      RefreshToken: StringField(data?["refresh_token"]),
      ExpiresIn: NumberField(data?["expires_in"]),
      Scope: StringField(data?["scope"]));
  }

  private static MicrosoftUserInfo NormalizeGraphMe(JsonNode? raw)
  {
    var data = raw as JsonObject;
    var id = data != null && data.ContainsKey("id") ? StringField(data["id"]) : null;
    if (string.IsNullOrWhiteSpace(id))
      throw new InvalidOAuthResponseException("Microsoft profile has no valid user ID");
    var email = new[] { StringField(data!["mail"]), StringField(data["userPrincipalName"]) }
      .FirstOrDefault(v => !string.IsNullOrEmpty(v));
    var displayName = StringField(data["displayName"]);
    string? name = !string.IsNullOrEmpty(displayName)
      ? displayName
      : string.Join(" ", new[] { StringField(data["givenName"]), StringField(data["surname"]) }.Where(v => v != null)).Trim();
    if (string.IsNullOrEmpty(name)) name = null;
    return new MicrosoftUserInfo(id, email, name, Picture: null);
  }

  public async Task<MicrosoftTokenSet> ExchangeCodeForTokens(string code, string redirectUri, string? codeVerifier = null)
  {
    var cfg = ResolveConfig();
    var body = OAuthProfile.FormEncode(
    [
      new("client_id", cfg.ClientId),
      new("client_secret", cfg.ClientSecret),
      new("code", code),
      new("code_verifier", codeVerifier),
      new("grant_type", "authorization_code"),
      new("redirect_uri", redirectUri)
    ]);
    try
    {
      var data = await OAuthProfile.SendJson(http, TokenEndpointFor(cfg.TenantId), authorization: null, body: body);
      return NormalizeTokenResponse(data);
    }
    catch (Exception error)
    {
      var safe = SanitizeError(error, cfg.ClientSecret, code, codeVerifier);
      await ReportRequestFailure("exchangeCodeForTokens", error);
      if (IsInvalidGrantRejection(error))
      {
        logger?.Write(Severity.Warn, "Microsoft OAuth token exchange rejected (invalid_grant):", safe.Message);
        throw new MicrosoftOAuthCodeRejectedError(safe.Message);
      }
      logger?.Write(Severity.Error, "Microsoft OAuth token exchange error:", safe.Message);
      throw safe;
    }
  }

  public async Task<MicrosoftUserInfo> GetUserInfo(string accessToken)
  {
    var cfg = ResolveConfig();
    try
    {
      if (!OAuthProfile.IsPrintableAsciiToken(accessToken))
        throw new InvalidOAuthResponseException("Microsoft Graph access token has an invalid format");
      var data = await OAuthProfile.SendJson(http, GraphMeUrl, "Bearer " + accessToken);
      return NormalizeGraphMe(data);
    }
    catch (Exception error)
    {
      var safe = SanitizeError(error, cfg.ClientSecret, accessToken);
      await ReportRequestFailure("getUserInfo", error);
      logger?.Write(Severity.Error, "Microsoft Graph /me error:", safe.Message);
      throw safe;
    }
  }

  public async Task<MicrosoftTokenSet> RefreshAccessToken(string refreshToken)
  {
    var cfg = ResolveConfig();
    var body = OAuthProfile.FormEncode(
    [
      new("client_id", cfg.ClientId),
      new("client_secret", cfg.ClientSecret),
      new("grant_type", "refresh_token"),
      new("refresh_token", refreshToken)
    ]);
    try
    {
      var data = await OAuthProfile.SendJson(http, TokenEndpointFor(cfg.TenantId), authorization: null, body: body);
      return NormalizeTokenResponse(data);
    }
    catch (Exception error)
    {
      var safe = SanitizeError(error, cfg.ClientSecret, refreshToken);
      await ReportRequestFailure("refreshAccessToken", error);
      logger?.Write(Severity.Error, "Microsoft OAuth refresh error:", safe.Message);
      throw safe;
    }
  }

  public void ClearJwksCache()
  {
    lock (jwksGate) jwksCache.Clear();
  }

  public Task<IReadOnlyList<MicrosoftJwk>> GetJwks(string tenantId, bool force = false, bool refreshOnMiss = false, Func<long>? now = null)
  {
    var currentMs = now != null ? now() : (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds();
    var url = JwksUrlFor(tenantId);
    CacheEntry entry;
    TaskCompletionSource<IReadOnlyList<MicrosoftJwk>> tcs;
    lock (jwksGate)
    {
      if (!jwksCache.TryGetValue(url, out var existing))
      {
        if (jwksCache.Count >= MaxCachedTenants) jwksCache.RemoveAt(0);
        existing = new CacheEntry();
        jwksCache[url] = existing;
      }
      entry = existing;
      if (entry.Pending != null) return entry.Pending;
      if (!force && currentMs < entry.ExpiresAt && (!refreshOnMiss || currentMs < entry.NextRotationCheck))
        return Task.FromResult(entry.Keys);
      if (refreshOnMiss) entry.NextRotationCheck = currentMs + RotationCooldownMs;
      tcs = new TaskCompletionSource<IReadOnlyList<MicrosoftJwk>>(TaskCreationOptions.RunContinuationsAsynchronously);
      entry.Pending = tcs.Task;
    }
    _ = RunFetchJwks(entry, url, currentMs, tcs);
    return tcs.Task;
  }

  private async Task RunFetchJwks(CacheEntry entry, string url, long currentMs, TaskCompletionSource<IReadOnlyList<MicrosoftJwk>> tcs)
  {
    try
    {
      var keys = await FetchKeys(url);
      lock (jwksGate)
      {
        entry.Keys = keys;
        entry.ExpiresAt = currentMs + JwksCacheTtlMs;
        entry.Pending = null;
      }
      tcs.SetResult(keys);
    }
    catch (Exception error)
    {
      lock (jwksGate) entry.Pending = null;
      tcs.SetException(error);
    }
  }

  private async Task<IReadOnlyList<MicrosoftJwk>> FetchKeys(string url)
  {
    try
    {
      var raw = await OAuthProfile.SendJson(http, url, authorization: null);
      var keysArray = raw is JsonObject obj ? obj["keys"] as JsonArray : null;
      if (keysArray == null || keysArray.Count == 0)
      {
        await OAuthTelemetry.Track(analytics, "oauth-microsoft", "getJwks", "Error", "Empty signing key response");
        return [];
      }
      List<MicrosoftJwk> result = [];
      foreach (var item in keysArray.OfType<JsonObject>())
      {
        string[]? x5c = item["x5c"] is JsonArray x5cArray
          ? x5cArray.Select(StringField).Where(s => s != null).Cast<string>().ToArray()
          : null;
        result.Add(new MicrosoftJwk(
          StringField(item["kty"]) ?? "",
          StringField(item["kid"]) ?? "",
          StringField(item["n"]) ?? "",
          StringField(item["e"]) ?? "",
          StringField(item["use"]),
          StringField(item["alg"]),
          x5c,
          StringField(item["issuer"])));
      }
      return result;
    }
    catch (Exception)
    {
      var error = new SigningKeyRequestError("Signing key request failed");
      await OAuthTelemetry.Track(analytics, "oauth-microsoft", "getJwks", "Error", error.Message);
      throw error;
    }
  }

  public static bool VerifyRs256Signature(MicrosoftJwk jwk, string signingInput, string signature)
  {
    if (jwk.Kty != "RSA" ||
        (jwk.Alg != null && jwk.Alg != "RS256") ||
        (jwk.Use != null && jwk.Use != "sig"))
    {
      return false;
    }
    using var rsa = RSA.Create();
    rsa.ImportParameters(new RSAParameters
    {
      Modulus = OAuthProfile.DecodeBase64Url(jwk.N),
      Exponent = OAuthProfile.DecodeBase64Url(jwk.E)
    });
    var sigBytes = OAuthProfile.DecodeBase64Url(signature);
    return rsa.VerifyData(
      Encoding.UTF8.GetBytes(signingInput),
      sigBytes,
      HashAlgorithmName.SHA256,
      RSASignaturePadding.Pkcs1);
  }

  private static bool IsMultiTenantAuthority(string tenantId) =>
    tenantId.ToLowerInvariant() is "common" or "organizations" or "consumers";

  public static string[] AllowedIssuers(string tenantId, string? tokenTid = null)
  {
    var authority = tenantId.ToLowerInvariant();
    var directory = tenantId;
    if (authority is "common" or "organizations" or "consumers")
    {
      if (string.IsNullOrEmpty(tokenTid) || !TenantGuidPattern.IsMatch(tokenTid)) return [];
      var personal = tokenTid.Equals(PersonalTenantId, StringComparison.OrdinalIgnoreCase);
      if ((authority == "organizations" && personal) || (authority == "consumers" && !personal)) return [];
      directory = tokenTid;
    }
    return
    [
      $"https://login.microsoftonline.com/{directory}/v2.0",
      $"https://sts.windows.net/{directory}/"
    ];
  }

  public async Task<MicrosoftIdTokenClaims> VerifyMicrosoftIdToken(
    string idToken,
    string tenantId,
    string audience,
    Func<long>? now = null,
    bool refreshOnMiss = true)
  {
    try
    {
      return await VerifyClaims(idToken, tenantId, audience, now, refreshOnMiss);
    }
    catch (Exception error)
    {
      if (error is not SigningKeyRequestError)
        await OAuthTelemetry.Track(analytics, "oauth-microsoft", "verifyIdToken", "Error", "ID token validation failed");
      throw;
    }
  }

  private static JsonObject DecodeJoseSegment(string segment)
  {
    var bytes = OAuthProfile.DecodeBase64Url(segment);
    return JsonNode.Parse(bytes) as JsonObject
      ?? throw new InvalidOperationException("Invalid JWT segment");
  }

  private static string ReplaceFirst(string source, string find, string replacement)
  {
    var idx = source.IndexOf(find, StringComparison.Ordinal);
    return idx < 0 ? source : string.Concat(source.AsSpan(0, idx), replacement, source.AsSpan(idx + find.Length));
  }

  private async Task<MicrosoftIdTokenClaims> VerifyClaims(
    string idToken,
    string tenantId,
    string audience,
    Func<long>? now,
    bool refreshOnMiss)
  {
    var nowSec = now != null ? now() : (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeSeconds();
    var segments = idToken.Split('.');
    if (segments.Length != 3) throw new InvalidOperationException("Invalid ID token: expected three segments");
    if (string.IsNullOrEmpty(segments[0]) || string.IsNullOrEmpty(segments[1]))
      throw new InvalidOperationException("Invalid ID token: empty segment");

    var header = DecodeJoseSegment(segments[0]);
    var alg = StringField(header["alg"]);
    if (alg != "RS256")
    {
      var algLabel = !header.TryGetPropertyValue("alg", out var algNode)
        ? "undefined"
        : algNode == null
          ? "null"
          : algNode.GetValueKind() == JsonValueKind.String
            ? algNode.GetValue<string>()
            : algNode.ToJsonString();
      throw new InvalidOperationException($"Unsupported alg: {algLabel}");
    }
    if (string.IsNullOrEmpty(segments[2])) throw new InvalidOperationException("Invalid ID token: empty signature");
    var kid = StringField(header["kid"]);
    if (string.IsNullOrEmpty(kid)) throw new InvalidOperationException("Invalid ID token: missing kid");

    var keys = await GetJwks(tenantId);
    var key = keys.FirstOrDefault(k => k.Kid == kid);
    if (key == null && refreshOnMiss)
    {
      keys = await GetJwks(tenantId, refreshOnMiss: true);
      key = keys.FirstOrDefault(k => k.Kid == kid);
    }
    if (key == null) throw new InvalidOperationException("Unknown signing key");

    var signingInput = $"{segments[0]}.{segments[1]}";
    if (!VerifyRs256Signature(key, signingInput, segments[2]))
      throw new InvalidOperationException("ID token signature verification failed");

    var payload = DecodeJoseSegment(segments[1]);
    var exp = NumberField(payload["exp"]);
    var iat = NumberField(payload["iat"]);
    var sub = StringField(payload["sub"]);
    var iss = StringField(payload["iss"]);
    var aud = StringField(payload["aud"]);
    var tid = StringField(payload["tid"]);

    if (string.IsNullOrWhiteSpace(sub) || string.IsNullOrEmpty(iss) || string.IsNullOrEmpty(aud) || exp == null || iat == null)
      throw new InvalidOperationException("ID token missing required claims");
    if (exp.Value <= nowSec)
      throw new InvalidOperationException("ID token expired");
    if (payload.TryGetPropertyValue("nbf", out var nbfNode))
    {
      var nbf = NumberField(nbfNode);
      if (nbf == null || nbf.Value > nowSec)
        throw new InvalidOperationException("ID token not yet active or invalid nbf");
    }
    if (aud != audience)
      throw new InvalidOperationException("ID token audience mismatch");
    if (!AllowedIssuers(tenantId, tid).Contains(iss, StringComparer.Ordinal))
      throw new InvalidOperationException("ID token issuer mismatch");
    var multiTenant = IsMultiTenantAuthority(tenantId);
    if (!multiTenant && tid != tenantId)
      throw new InvalidOperationException("ID token tenant mismatch");
    if (key.Issuer != null || multiTenant)
    {
      if (string.IsNullOrEmpty(tid) || key.Issuer == null || ReplaceFirst(key.Issuer, "{tenantid}", tid) != iss)
        throw new InvalidOperationException("ID token signing key issuer mismatch");
    }

    return new MicrosoftIdTokenClaims(
      Sub: sub,
      Iss: iss,
      Aud: aud,
      Exp: exp.Value,
      Iat: iat.Value,
      Email: StringField(payload["email"]),
      PreferredUsername: StringField(payload["preferred_username"]),
      Name: StringField(payload["name"]),
      Tid: tid,
      Oid: StringField(payload["oid"]),
      Claims: payload.DeepClone().AsObject());
  }

  public async Task<MicrosoftIdTokenClaims> VerifyIdToken(string idToken)
  {
    var cfg = ResolveConfig();
    try
    {
      return await VerifyMicrosoftIdToken(idToken, cfg.TenantId, cfg.ClientId);
    }
    catch (Exception error)
    {
      var safe = SanitizeError(error, cfg.ClientSecret, idToken);
      logger?.Write(Severity.Error, "Microsoft ID token verify error:", safe.Message);
      throw safe;
    }
  }

  public async Task<JsonObject?> Verify(string code, string? verifier = null, string? redirectUri = null)
  {
    var effectiveRedirect = !string.IsNullOrEmpty(redirectUri) ? redirectUri : (config["APP_ORIGIN"] ?? "");
    MicrosoftTokenSet tokenSet;
    try
    {
      tokenSet = await ExchangeCodeForTokens(code, effectiveRedirect, verifier);
    }
    catch (MicrosoftOAuthCodeRejectedError)
    {
      return null;
    }
    var userInfo = await GetUserInfo(tokenSet.AccessToken);
    var oauthData = new JsonObject { ["id"] = userInfo.Id };
    if (userInfo.Email != null) oauthData["email"] = userInfo.Email;
    if (userInfo.Name != null) oauthData["name"] = userInfo.Name;
    var result = new JsonObject
    {
      ["username"] = (string.IsNullOrEmpty(userInfo.Email) ? userInfo.Id : userInfo.Email) + "@" + ServerName,
      ["emailVerified"] = false,
      ["oauthServer"] = ServerName,
      ["oauthId"] = userInfo.Id,
      ["oauthData"] = oauthData
    };
    if (userInfo.Name != null) result["name"] = userInfo.Name;
    if (userInfo.Email != null) result["email"] = userInfo.Email;
    return result;
  }

  private static string? StringField(JsonNode? node) =>
    node?.GetValueKind() == JsonValueKind.String ? node!.GetValue<string>() : null;

  private static double? NumberField(JsonNode? node) =>
    node?.GetValueKind() == JsonValueKind.Number && node!.Deserialize<double>() is var value && double.IsFinite(value)
      ? value
      : null;
}
