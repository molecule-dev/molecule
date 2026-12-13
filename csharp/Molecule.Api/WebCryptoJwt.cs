using Microsoft.AspNetCore.WebUtilities;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;
using Molecule.Core;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Api;

public sealed class WebCryptoJwt : ISessionTokens, IAsyncJwtProvider
{
  readonly TimeProvider clock;
  readonly long lifetime;
  readonly JsonWebTokenHandler handler = new() { SetDefaultTimesOnTokenCreation = false };
  readonly SigningCredentials credentials;
  readonly TokenValidationParameters validation;
  public WebCryptoJwt(string secret, long expiresInSeconds = 604800, TimeProvider? timeProvider = null)
  {
    var bytes = Encoding.UTF8.GetBytes(secret);
    if (bytes.Length < 32) throw new ArgumentException("JWT signing requires a secret of at least 32 bytes.");
    if (expiresInSeconds is <= 0 or > 9007199254740991) throw new ArgumentException("JWT lifetime must be a positive integer in seconds.");
    lifetime = expiresInSeconds;
    clock = timeProvider ?? TimeProvider.System;
    var key = new SymmetricSecurityKey(bytes);
    credentials = new SigningCredentials(key, SecurityAlgorithms.HmacSha256);
    validation = new TokenValidationParameters
    {
      RequireSignedTokens = true,
      ValidateIssuerSigningKey = true,
      IssuerSigningKey = key,
      ValidAlgorithms = [SecurityAlgorithms.HmacSha256],
      ValidateAudience = false,
      ValidateIssuer = false,
      ValidateLifetime = true,
      RequireExpirationTime = true,
      ClockSkew = TimeSpan.Zero,
      LifetimeValidator = (before, expires, _, _) =>
      {
        var now = DateTimeOffset.FromUnixTimeSeconds(clock.GetUtcNow().ToUnixTimeSeconds()).UtcDateTime;
        return (!before.HasValue || before <= now) && expires > now;
      }
    };
  }
  string Issue(JsonObject payload, long issued, long expires)
  {
    var copy = payload.DeepClone().AsObject();
    copy["iat"] = issued;
    copy["exp"] = expires;
    return handler.CreateToken(copy.ToJsonString(), credentials);
  }
  public Task<string> SignAsync(JsonObject payload)
  {
    var issued = clock.GetUtcNow().ToUnixTimeSeconds();
    return Task.FromResult(Issue(payload, issued, issued + lifetime));
  }
  public string Sign(SessionClaims claims, DateTimeOffset issued, DateTimeOffset expires) =>
    Issue(JsonSerializer.SerializeToNode(claims, JsonSerializerOptions.Web)!.AsObject(), issued.ToUnixTimeSeconds(), expires.ToUnixTimeSeconds());
  static JsonObject? Part(string value)
  {
    try { return JsonNode.Parse(WebEncoders.Base64UrlDecode(value)) as JsonObject; }
    catch (Exception e) when (e is JsonException or FormatException or ArgumentException) { return null; }
  }
  public static JsonObject? Decode(string token) => token is not null && token.Split('.') is [_, var body, _] ? Part(body) : null;
  JsonObject? IAsyncJwtProvider.Decode(string token) => Decode(token);
  Task<JsonObject> IAsyncJwtProvider.VerifyAsync(string token) => VerifyPayloadAsync(token);
  public async Task<JsonObject> VerifyPayloadAsync(string token)
  {
    if (token.Length > handler.MaximumTokenSizeInBytes || !handler.CanReadToken(token)) throw new SecurityTokenException("Invalid Compact JWS");
    var result = await handler.ValidateTokenAsync(token, validation);
    if (!result.IsValid) throw new SecurityTokenException("JWT verification failed.");
    var header = Part(token.Split('.')[0]);
    if (header?["alg"]?.GetValueKind() != JsonValueKind.String || header["alg"]!.GetValue<string>() != "HS256" ||
      header["typ"]?.GetValueKind() != JsonValueKind.String || header["typ"]!.ToString().ToLowerInvariant() is not ("jwt" or "application/jwt") ||
      header.ContainsKey("crit"))
      throw new SecurityTokenException("JWT header rejected.");
    var payload = Decode(token);
    if (payload?["iat"]?.GetValueKind() != JsonValueKind.Number || payload["exp"]?.GetValueKind() != JsonValueKind.Number ||
      payload.ContainsKey("nbf") && payload["nbf"]?.GetValueKind() != JsonValueKind.Number) throw new SecurityTokenException("Invalid JWT time claims.");
    return payload;
  }
  public async Task<SessionClaims?> VerifyAsync(string token)
  {
    if (token.Length > 16384) return null;
    try
    {
      var payload = await VerifyPayloadAsync(token);
      if (Guid.TryParse(payload["id"]?.ToString(), out var id) && Guid.TryParse(payload["userId"]?.ToString(), out var user) && Guid.TryParse(payload["deviceId"]?.ToString(), out var device)) return new(id, user, device);
    }
    catch (Exception e) when (e is SecurityTokenException or JsonException or ArgumentException or InvalidOperationException) { return null; }
    return null;
  }
}
