using System.Security.Cryptography;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;
using Molecule.Core;

namespace Molecule.Api;

public sealed class RsaSessionTokens : ISessionTokens, IDisposable
{
  private readonly RSA signer = RSA.Create();
  private readonly RSA verifier = RSA.Create();
  private readonly JsonWebTokenHandler handler = new() { SetDefaultTimesOnTokenCreation = false };
  private readonly SigningCredentials credentials;
  private readonly TokenValidationParameters validation;

  public RsaSessionTokens(IConfiguration config, IWebHostEnvironment environment, TimeProvider clock)
  {
    var algorithm = config["JWT_ALGORITHM"] ?? "RS256";
    if (algorithm is not ("RS256" or "RS384" or "RS512" or "PS256" or "PS384" or "PS512"))
      throw new InvalidOperationException("The RSA session provider requires RS256, RS384, RS512, PS256, PS384 or PS512.");
    var folder = Path.Combine(config["JWT_KEYS_DIR"] ?? Path.Combine(environment.ContentRootPath, ".keys"), environment.EnvironmentName.ToLowerInvariant());
    var privateFile = Path.Combine(folder, "jwt_private_key.pem");
    var publicFile = Path.Combine(folder, "jwt_public_key.pem");
    var privatePem = config["JWT_PRIVATE_KEY"];
    var publicPem = config["JWT_PUBLIC_KEY"];
    if (string.IsNullOrWhiteSpace(privatePem))
    {
      if (File.Exists(privateFile))
      {
        privatePem = File.ReadAllText(privateFile);
        if (File.Exists(publicFile)) publicPem ??= File.ReadAllText(publicFile);
      }
      else if (!environment.IsDevelopment() && !environment.IsEnvironment("Test"))
        throw new InvalidOperationException("Set JWT_PRIVATE_KEY or mount the JWT signing key in JWT_KEYS_DIR.");
    }
    if (!string.IsNullOrWhiteSpace(privatePem)) signer.ImportFromPem(privatePem.Replace("\\n", "\n"));
    else signer.KeySize = 2048;
    if (signer.KeySize < 2048) throw new InvalidOperationException("JWT signing keys must be at least 2048 bits.");
    if (string.IsNullOrWhiteSpace(publicPem)) verifier.ImportParameters(signer.ExportParameters(false));
    else verifier.ImportFromPem(publicPem.Replace("\\n", "\n"));
    if (!signer.ExportSubjectPublicKeyInfo().SequenceEqual(verifier.ExportSubjectPublicKeyInfo()))
      throw new InvalidOperationException("The JWT signing and verification keys do not match.");
    credentials = new SigningCredentials(new RsaSecurityKey(signer), algorithm);
    validation = new TokenValidationParameters
    {
      RequireSignedTokens = true,
      ValidateIssuerSigningKey = true,
      IssuerSigningKey = new RsaSecurityKey(verifier),
      ValidAlgorithms = [algorithm],
      RequireExpirationTime = true,
      ValidateLifetime = true,
      ClockSkew = TimeSpan.Zero,
      LifetimeValidator = (before, expires, _, _) =>
      {
        var now = clock.GetUtcNow().UtcDateTime;
        return (!before.HasValue || before.Value <= now) && expires.HasValue && expires.Value > now;
      },
      ValidateAudience = false,
      ValidateIssuer = false
    };
  }
  public string Sign(SessionClaims claims, DateTimeOffset issued, DateTimeOffset expires) => handler.CreateToken(new SecurityTokenDescriptor
  {
    SigningCredentials = credentials,
    IssuedAt = issued.UtcDateTime,
    Expires = expires.UtcDateTime,
    Claims = new Dictionary<string, object> { { "id", claims.Id.ToString() }, { "userId", claims.UserId.ToString() }, { "deviceId", claims.DeviceId.ToString() } }
  });
  public async Task<SessionClaims?> VerifyAsync(string token)
  {
    if (token.Length > 16384 || !handler.CanReadToken(token)) return null;
    var result = await handler.ValidateTokenAsync(token, validation);
    if (!result.IsValid) return null;
    var claims = result.Claims;
    if (!Guid.TryParse((claims.TryGetValue("id", out var idClaim) ? idClaim as string : null), out var id) ||
       !Guid.TryParse((claims.TryGetValue("userId", out var userIdClaim) ? userIdClaim as string : null), out var user) ||
       !Guid.TryParse((claims.TryGetValue("deviceId", out var deviceIdClaim) ? deviceIdClaim as string : null), out var device)) return null;
    return new(id, user, device);
  }
  public void Dispose() { signer.Dispose(); verifier.Dispose(); }
}
