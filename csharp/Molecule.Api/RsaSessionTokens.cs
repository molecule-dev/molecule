using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;
using Molecule.Core;

namespace Molecule.Api;

public sealed class RsaSessionTokens : ISessionTokens, IDisposable
{
  private readonly RSA? signer;
  private readonly RSA verifier = RSA.Create();
  private readonly JsonWebTokenHandler handler = new() { SetDefaultTimesOnTokenCreation = false };
  private readonly SigningCredentials? credentials;
  private readonly TokenValidationParameters validation;

  private static void Publish(string target, string pem)
  {
    var temporary = target + "." + Guid.NewGuid() + ".tmp";
    var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
    if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
    using (var file = new FileStream(temporary, options))
    {
      try { file.Write(Encoding.UTF8.GetBytes(pem)); file.Flush(true); }
      catch { file.Dispose(); File.Delete(temporary); throw; }
    }
    try { File.Move(temporary, target); }
    catch (IOException) when (File.Exists(target)) { /* Another process published the key first. */ }
    finally { File.Delete(temporary); }
  }

  private static void EnsureDevelopmentKeys(string folder, string privateFile, string publicFile)
  {
    if (OperatingSystem.IsWindows()) Directory.CreateDirectory(folder);
    else Directory.CreateDirectory(folder, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    using var rsa = RSA.Create(2048);
    if (!File.Exists(privateFile))
    {
      if (File.Exists(publicFile)) throw new InvalidOperationException("The private signing key is missing for the installed public key.");
      Publish(privateFile, rsa.ExportPkcs8PrivateKeyPem());
    }
    // Always derive the public part from the winner of the atomic private-key creation.
    if (!File.Exists(publicFile))
    {
      rsa.ImportFromPem(File.ReadAllText(privateFile));
      Publish(publicFile, rsa.ExportSubjectPublicKeyInfoPem());
    }
  }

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
    var verifyOnly = string.IsNullOrWhiteSpace(privatePem) && !string.IsNullOrWhiteSpace(publicPem);
    if (!verifyOnly)
    {
      if (string.IsNullOrWhiteSpace(privatePem))
      {
        if ((environment.IsDevelopment() || environment.IsEnvironment("Test")) && (!File.Exists(privateFile) || !File.Exists(publicFile)))
          EnsureDevelopmentKeys(folder, privateFile, publicFile);
        if (File.Exists(privateFile))
        {
          privatePem = File.ReadAllText(privateFile);
          if (File.Exists(publicFile)) publicPem ??= File.ReadAllText(publicFile);
        }
        else
          throw new InvalidOperationException("Set JWT_PRIVATE_KEY or mount the JWT signing key in JWT_KEYS_DIR.");
      }
      signer = RSA.Create();
      if (!string.IsNullOrWhiteSpace(privatePem)) signer.ImportFromPem(JwtKeyManager.NormalizePem(privatePem));
      else throw new InvalidOperationException("The JWT signing key is empty.");
      if (signer.KeySize < 2048) throw new InvalidOperationException("JWT signing keys must be at least 2048 bits.");
      if (string.IsNullOrWhiteSpace(publicPem)) verifier.ImportParameters(signer.ExportParameters(false));
      else verifier.ImportFromPem(JwtKeyManager.NormalizePem(publicPem));
      if (!signer.ExportSubjectPublicKeyInfo().SequenceEqual(verifier.ExportSubjectPublicKeyInfo()))
        throw new InvalidOperationException("The JWT signing and verification keys do not match.");
      credentials = new SigningCredentials(new RsaSecurityKey(signer) { CryptoProviderFactory = new CryptoProviderFactory { CacheSignatureProviders = false } }, algorithm);
    }
    else
    {
      verifier.ImportFromPem(JwtKeyManager.NormalizePem(publicPem!));
      if (verifier.KeySize < 2048) throw new InvalidOperationException("JWT verification keys must be at least 2048 bits.");
    }
    validation = new TokenValidationParameters
    {
      RequireSignedTokens = true,
      ValidateIssuerSigningKey = true,
      IssuerSigningKey = new RsaSecurityKey(verifier) { CryptoProviderFactory = new CryptoProviderFactory { CacheSignatureProviders = false } },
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

  public string Sign(SessionClaims claims, DateTimeOffset issued, DateTimeOffset expires)
  {
    if (credentials is null) throw new InvalidOperationException("JWT private key is required for signing.");
    return handler.CreateToken(new SecurityTokenDescriptor
    {
      SigningCredentials = credentials,
      IssuedAt = issued.UtcDateTime,
      Expires = expires.UtcDateTime,
      Claims = new Dictionary<string, object> { { "id", claims.Id.ToString() }, { "userId", claims.UserId.ToString() }, { "deviceId", claims.DeviceId.ToString() } }
    });
  }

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

  public void Dispose() { signer?.Dispose(); verifier.Dispose(); }
}

public sealed partial class JsonWebTokenProvider(TimeProvider? clock = null) : IJwtProvider
{
  private readonly TimeProvider time = clock ?? TimeProvider.System;

  [GeneratedRegex(@"^[a-zA-Z0-9\-_]+\.[a-zA-Z0-9\-_]+\.([a-zA-Z0-9\-_]+)?$")]
  private static partial Regex JwsPattern();

  [GeneratedRegex(@"^(-?(?:\d+)?\.?\d+)\s*(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)?$", RegexOptions.IgnoreCase)]
  private static partial Regex DurationPattern();

  private static bool IsNonEmptyString(object? value) =>
    value is string s && !string.IsNullOrWhiteSpace(s);

  private static string[]? ExtractNonEmptyStrings(object value)
  {
    if (value is string s) return !string.IsNullOrWhiteSpace(s) ? [s] : null;
    if (value is IEnumerable<string> items)
    {
      var list = items.ToArray();
      return list.Length > 0 && list.All(item => !string.IsNullOrWhiteSpace(item)) ? list : null;
    }
    if (value is System.Collections.IEnumerable raw)
    {
      var list = new List<string>();
      foreach (var item in raw)
      {
        if (item is not string str || string.IsNullOrWhiteSpace(str)) return null;
        list.Add(str);
      }
      return list.Count > 0 ? list.ToArray() : null;
    }
    return null;
  }

  private static bool TryGetFiniteNumber(object? value, out double number)
  {
    switch (value)
    {
      case int i: number = i; return true;
      case long l: number = l; return true;
      case short sh: number = sh; return true;
      case byte b: number = b; return true;
      case float f when float.IsFinite(f): number = f; return true;
      case double d when double.IsFinite(d): number = d; return true;
      case decimal m: number = (double)m; return true;
      default: number = 0; return false;
    }
  }

  private static bool TryGetNumericNode(JsonNode? node, out double number)
  {
    if (node is JsonValue val && val.TryGetValue<double>(out var d) && double.IsFinite(d))
    {
      number = d;
      return true;
    }
    number = 0;
    return false;
  }

  private static double? ParseMsDuration(string value)
  {
    if (value.Length == 0 || value.Length > 100) return null;
    var match = DurationPattern().Match(value);
    if (!match.Success) return null;
    if (!double.TryParse(match.Groups[1].Value, NumberStyles.Float, CultureInfo.InvariantCulture, out var n) || !double.IsFinite(n))
      return null;
    var unit = match.Groups[2].Value.ToLowerInvariant();
    return unit switch
    {
      "" or "ms" or "msec" or "msecs" or "millisecond" or "milliseconds" => n,
      "s" or "sec" or "secs" or "second" or "seconds" => n * 1000d,
      "m" or "min" or "mins" or "minute" or "minutes" => n * 60_000d,
      "h" or "hr" or "hrs" or "hour" or "hours" => n * 3_600_000d,
      "d" or "day" or "days" => n * 86_400_000d,
      "w" or "week" or "weeks" => n * 604_800_000d,
      "y" or "yr" or "yrs" or "year" or "years" => n * 31_557_600_000d,
      _ => null,
    };
  }

  private static long ComputeTimespan(object value, long timestamp, string optionName)
  {
    if (value is string s)
    {
      var ms = ParseMsDuration(s);
      if (ms is null)
        throw new ArgumentException($"\"{optionName}\" should be a number of seconds or string representing a timespan eg: \"1d\", \"20h\", 60");
      return (long)Math.Floor(timestamp + ms.Value / 1000d);
    }
    if (TryGetFiniteNumber(value, out var seconds))
      return (long)Math.Floor(timestamp + seconds);
    throw new ArgumentException($"\"{optionName}\" should be a number of seconds or string representing a timespan eg: \"1d\", \"20h\", 60");
  }

  private static HashAlgorithmName HashFor(string alg) => alg[^3..] switch
  {
    "256" => HashAlgorithmName.SHA256,
    "384" => HashAlgorithmName.SHA384,
    "512" => HashAlgorithmName.SHA512,
    _ => throw new ArgumentException("JWT signing requires a supported signature algorithm."),
  };

  private static int CurveSizeFor(string alg) => alg switch
  {
    "ES256" => 256,
    "ES384" => 384,
    "ES512" => 521,
    _ => throw new ArgumentException("JWT signing requires a supported signature algorithm."),
  };

  private enum KeyKind { Symmetric, Rsa, Ec }

  private static KeyKind ClassifyKey(string key)
  {
    if (key.Contains("-----BEGIN ", StringComparison.Ordinal))
    {
      try
      {
        using var rsa = RSA.Create();
        rsa.ImportFromPem(key);
        return KeyKind.Rsa;
      }
      catch (Exception) { /* try EC */ }
      try
      {
        using var ec = ECDsa.Create();
        ec.ImportFromPem(key);
        return KeyKind.Ec;
      }
      catch (Exception) { /* fall through */ }
    }
    return KeyKind.Symmetric;
  }

  private static byte[] SignBytes(string alg, byte[] input, string privateKey)
  {
    if (alg.StartsWith("HS", StringComparison.Ordinal))
    {
      var kind = ClassifyKey(privateKey);
      if (kind != KeyKind.Symmetric)
        throw new SecurityTokenException($"secretOrPrivateKey must be a symmetric key when using {alg}");
      var keyBytes = Encoding.UTF8.GetBytes(privateKey);
      return alg switch
      {
        "HS256" => HMACSHA256.HashData(keyBytes, input),
        "HS384" => HMACSHA384.HashData(keyBytes, input),
        "HS512" => HMACSHA512.HashData(keyBytes, input),
        _ => throw new ArgumentException("JWT signing requires a supported signature algorithm."),
      };
    }

    if (alg.StartsWith("RS", StringComparison.Ordinal) || alg.StartsWith("PS", StringComparison.Ordinal))
    {
      var kind = ClassifyKey(privateKey);
      if (kind == KeyKind.Symmetric)
        throw new SecurityTokenException($"secretOrPrivateKey must be an asymmetric key when using {alg}");
      if (kind != KeyKind.Rsa)
        throw new SecurityTokenException($"\"alg\" parameter for \"ec\" key type must be one of: ES256, ES384, ES512.");
      using var rsa = RSA.Create();
      rsa.ImportFromPem(privateKey);
      if (rsa.KeySize < 2048)
        throw new SecurityTokenException("secretOrPrivateKey has a minimum key size of 2048 bits for RS/PS algorithms");
      var padding = alg.StartsWith("PS", StringComparison.Ordinal) ? RSASignaturePadding.Pss : RSASignaturePadding.Pkcs1;
      return rsa.SignData(input, HashFor(alg), padding);
    }

    if (alg.StartsWith("ES", StringComparison.Ordinal))
    {
      var kind = ClassifyKey(privateKey);
      if (kind == KeyKind.Symmetric)
        throw new SecurityTokenException($"secretOrPrivateKey must be an asymmetric key when using {alg}");
      if (kind != KeyKind.Ec)
        throw new SecurityTokenException($"\"alg\" parameter for \"rsa\" key type must be one of: RS256, PS256, RS384, PS384, RS512, PS512.");
      using var ec = ECDsa.Create();
      ec.ImportFromPem(privateKey);
      var requiredBits = CurveSizeFor(alg);
      if (ec.KeySize != requiredBits)
        throw new SecurityTokenException($"\"alg\" parameter \"{alg}\" requires matching EC curve.");
      return ec.SignData(input, HashFor(alg), DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
    }

    throw new ArgumentException("JWT signing requires a supported signature algorithm.");
  }

  private static bool VerifyBytes(string alg, byte[] input, byte[] signature, string publicKey, KeyKind kind)
  {
    if (alg.StartsWith("HS", StringComparison.Ordinal))
    {
      if (kind != KeyKind.Symmetric)
        throw new SecurityTokenException($"secretOrPublicKey must be a symmetric key when using {alg}");
      var keyBytes = Encoding.UTF8.GetBytes(publicKey);
      var expected = alg switch
      {
        "HS256" => HMACSHA256.HashData(keyBytes, input),
        "HS384" => HMACSHA384.HashData(keyBytes, input),
        "HS512" => HMACSHA512.HashData(keyBytes, input),
        _ => throw new SecurityTokenException("invalid algorithm"),
      };
      return CryptographicOperations.FixedTimeEquals(expected, signature);
    }

    if (alg.StartsWith("RS", StringComparison.Ordinal) || alg.StartsWith("PS", StringComparison.Ordinal))
    {
      if (kind == KeyKind.Symmetric)
        throw new SecurityTokenException($"secretOrPublicKey must be an asymmetric key when using {alg}");
      if (kind != KeyKind.Rsa)
        throw new SecurityTokenException($"\"alg\" parameter for \"ec\" key type must be one of: ES256, ES384, ES512.");
      using var rsa = RSA.Create();
      rsa.ImportFromPem(publicKey);
      var padding = alg.StartsWith("PS", StringComparison.Ordinal) ? RSASignaturePadding.Pss : RSASignaturePadding.Pkcs1;
      return rsa.VerifyData(input, signature, HashFor(alg), padding);
    }

    if (alg.StartsWith("ES", StringComparison.Ordinal))
    {
      if (kind == KeyKind.Symmetric)
        throw new SecurityTokenException($"secretOrPublicKey must be an asymmetric key when using {alg}");
      if (kind != KeyKind.Ec)
        throw new SecurityTokenException($"\"alg\" parameter for \"rsa\" key type must be one of: RS256, PS256, RS384, PS384, RS512, PS512.");
      using var ec = ECDsa.Create();
      ec.ImportFromPem(publicKey);
      var requiredBits = CurveSizeFor(alg);
      if (ec.KeySize != requiredBits)
        throw new SecurityTokenException($"\"alg\" parameter \"{alg}\" requires matching EC curve.");
      return ec.VerifyData(input, signature, HashFor(alg), DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
    }

    throw new SecurityTokenException("invalid algorithm");
  }

  public string Sign(JsonObject payload, JwtSignOptions? options = null, string? privateKey = null)
  {
    if (string.IsNullOrEmpty(privateKey))
    {
      throw new InvalidOperationException(
        "JWT private key is required for signing: call sign() from @molecule/api-jwt, which passes " +
        "JWT_PRIVATE_KEY, or pass the key as the third argument of getProvider().sign().");
    }

    var customHeader = options?.Header;
    if (customHeader is not null && customHeader.ContainsKey("__proto__"))
      throw new ArgumentException("Invalid JWT signing header.");

    object? rawHeaderAlg = null;
    var hasHeaderAlg = customHeader is not null && customHeader.TryGetValue("alg", out rawHeaderAlg);

    object? selectedAlg = options?.Algorithm ?? (hasHeaderAlg ? rawHeaderAlg : null) ?? "HS256";
    if (selectedAlg is not string algorithm || !JwtKeyManager.IsValidAlgorithm(algorithm))
      throw new ArgumentException("JWT signing requires a supported signature algorithm.");

    if (hasHeaderAlg && (rawHeaderAlg is not string hdrAlgStr || !string.Equals(hdrAlgStr, algorithm, StringComparison.Ordinal)))
      throw new ArgumentException("JWT header algorithm must match the signing algorithm.");

    var copy = payload.DeepClone().AsObject();
    long timestamp;
    if (copy.TryGetPropertyValue("iat", out var iatNode) && TryGetNumericNode(iatNode, out var existingIat))
    {
      timestamp = (long)Math.Floor(existingIat);
    }
    else
    {
      timestamp = time.GetUtcNow().ToUnixTimeSeconds();
      if (!copy.ContainsKey("iat")) copy["iat"] = timestamp;
    }

    if (options?.ExpiresIn is not null)
    {
      if (copy.ContainsKey("exp"))
        throw new ArgumentException("Bad \"options.expiresIn\" option the payload already has an \"exp\" property.");
      copy["exp"] = ComputeTimespan(options.ExpiresIn, timestamp, "expiresIn");
    }

    if (options?.NotBefore is not null)
    {
      if (copy.ContainsKey("nbf"))
        throw new ArgumentException("Bad \"options.notBefore\" option the payload already has an \"nbf\" property.");
      copy["nbf"] = ComputeTimespan(options.NotBefore, timestamp, "notBefore");
    }

    if (options?.Audience is not null)
    {
      if (copy.ContainsKey("aud"))
        throw new ArgumentException("Bad \"options.audience\" option the payload already has an \"aud\" property.");
      if (options.Audience is string audStr) copy["aud"] = audStr;
      else if (options.Audience is IEnumerable<string> audList)
      {
        var arr = new JsonArray();
        foreach (var item in audList) arr.Add(item);
        copy["aud"] = arr;
      }
      else
      {
        throw new ArgumentException("\"audience\" must be a string or an array of strings.");
      }
    }

    if (options?.Issuer is not null)
    {
      if (copy.ContainsKey("iss"))
        throw new ArgumentException("Bad \"options.issuer\" option the payload already has an \"iss\" property.");
      copy["iss"] = options.Issuer;
    }

    if (options?.Subject is not null)
    {
      if (copy.ContainsKey("sub"))
        throw new ArgumentException("Bad \"options.subject\" option the payload already has an \"sub\" property.");
      copy["sub"] = options.Subject;
    }

    if (options?.JwtId is not null)
    {
      if (copy.ContainsKey("jti"))
        throw new ArgumentException("Bad \"options.jwtid\" option the payload already has an \"jti\" property.");
      copy["jti"] = options.JwtId;
    }

    var header = new JsonObject { ["alg"] = algorithm, ["typ"] = "JWT" };
    if (customHeader is not null)
    {
      foreach (var (k, v) in customHeader)
        header[k] = JsonSerializer.SerializeToNode(v);
    }
    header["alg"] = algorithm;
    if (options?.KeyId is not null) header["kid"] = options.KeyId;

    var headerPart = WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(header.ToJsonString()));
    var payloadPart = WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(copy.ToJsonString()));
    var signingInput = headerPart + "." + payloadPart;
    var signature = SignBytes(algorithm, Encoding.UTF8.GetBytes(signingInput), privateKey);
    return signingInput + "." + WebEncoders.Base64UrlEncode(signature);
  }

  public JsonNode Verify(string token, JwtVerifyOptions? options = null, string? publicKey = null)
  {
    if (string.IsNullOrEmpty(publicKey))
    {
      throw new InvalidOperationException(
        "JWT public key is required for verification: call verify() from @molecule/api-jwt, which " +
        "passes JWT_PUBLIC_KEY, or pass the key as the third argument of getProvider().verify().");
    }

    // Security-hardened validation matching @molecule/api-jwt-jsonwebtoken.
    // ignoreExpiration and ignoreNotBefore are always forced to false.
    if (options?.Algorithms is not null)
    {
      if (options.Algorithms.Length == 0 || !options.Algorithms.All(JwtKeyManager.IsValidAlgorithm))
        throw new ArgumentException("JWT algorithms must be a non-empty array of supported signature algorithms.");
    }

    string[]? expectedIssuers = null;
    if (options?.Issuer is not null)
    {
      expectedIssuers = ExtractNonEmptyStrings(options.Issuer)
        ?? throw new ArgumentException("JWT issuer must be a non-empty string or array of non-empty strings.");
    }

    string[]? expectedAudiences = null;
    if (options?.Audience is not null)
    {
      expectedAudiences = ExtractNonEmptyStrings(options.Audience)
        ?? throw new ArgumentException("JWT audience must be a non-empty string or array of non-empty strings.");
    }

    if (options?.Subject is not null && !IsNonEmptyString(options.Subject))
      throw new ArgumentException("JWT subject must be a non-empty string.");

    object? effectiveMaxAge = options?.MaxAge;
    if (effectiveMaxAge is not null)
    {
      if (TryGetFiniteNumber(effectiveMaxAge, out var maxAgeNum))
      {
        if (maxAgeNum == 0) effectiveMaxAge = "0s";
      }
      else if (!IsNonEmptyString(effectiveMaxAge))
      {
        throw new ArgumentException("JWT maxAge must be a finite number or a non-empty duration.");
      }
    }

    var clockTolerance = 0d;
    if (options?.ClockTolerance is double tol)
    {
      if (!double.IsFinite(tol) || tol < 0)
        throw new ArgumentOutOfRangeException(null, "JWT clock tolerance must be a finite, non-negative number of seconds.");
      clockTolerance = tol;
    }

    if (string.IsNullOrEmpty(token)) throw new SecurityTokenException("jwt must be provided");
    var parts = token.Split('.');
    if (parts.Length != 3) throw new SecurityTokenException("jwt malformed");

    var decoded = Decode(token, new(Complete: true)) as JsonObject
      ?? throw new SecurityTokenException("invalid token");

    if (string.IsNullOrWhiteSpace(parts[2]))
      throw new SecurityTokenException("jwt signature is required");

    var header = decoded["header"] as JsonObject ?? throw new SecurityTokenException("invalid token");
    var alg = header["alg"]?.GetValueKind() == JsonValueKind.String ? header["alg"]!.GetValue<string>() : null;

    var keyKind = ClassifyKey(publicKey);
    var allowedAlgorithms = options?.Algorithms ?? keyKind switch
    {
      KeyKind.Rsa => ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512"],
      KeyKind.Ec => ["ES256", "ES384", "ES512"],
      _ => ["HS256", "HS384", "HS512"],
    };

    if (string.IsNullOrEmpty(alg) || !allowedAlgorithms.Contains(alg, StringComparer.Ordinal))
      throw new SecurityTokenException("invalid algorithm");

    byte[] sigBytes;
    try { sigBytes = WebEncoders.Base64UrlDecode(parts[2]); }
    catch (Exception) { throw new SecurityTokenException("invalid signature"); }

    var inputBytes = Encoding.UTF8.GetBytes(parts[0] + "." + parts[1]);
    if (!VerifyBytes(alg, inputBytes, sigBytes, publicKey, keyKind))
      throw new SecurityTokenException("invalid signature");

    var payload = decoded["payload"];
    var now = time.GetUtcNow().ToUnixTimeSeconds();
    if (payload is JsonObject claims)
    {
      if (claims.TryGetPropertyValue("nbf", out var nbfNode))
      {
        if (!TryGetNumericNode(nbfNode, out var nbf))
          throw new SecurityTokenException("invalid nbf value");
        if (nbf > now + clockTolerance)
          throw new SecurityTokenNotYetValidException("jwt not active");
      }

      if (claims.TryGetPropertyValue("exp", out var expNode))
      {
        if (!TryGetNumericNode(expNode, out var exp))
          throw new SecurityTokenException("invalid exp value");
        if (now >= exp + clockTolerance)
          throw new SecurityTokenExpiredException("jwt expired");
      }

      if (expectedAudiences is not null)
      {
        var tokenAuds = claims["aud"] switch
        {
          JsonValue v when v.TryGetValue<string>(out var s) => [s],
          JsonArray a => a.Select(n => n is JsonValue v && v.TryGetValue<string>(out var s) ? s : null).OfType<string>().ToArray(),
          _ => Array.Empty<string>(),
        };
        if (!tokenAuds.Any(a => expectedAudiences.Contains(a, StringComparer.Ordinal)))
          throw new SecurityTokenInvalidAudienceException($"jwt audience invalid. expected: {string.Join(" or ", expectedAudiences)}");
      }

      if (expectedIssuers is not null)
      {
        var tokenIss = claims["iss"] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
        if (tokenIss is null || !expectedIssuers.Contains(tokenIss, StringComparer.Ordinal))
          throw new SecurityTokenInvalidIssuerException($"jwt issuer invalid. expected: {string.Join(',', expectedIssuers)}");
      }

      if (options?.Subject is not null)
      {
        var tokenSub = claims["sub"] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
        if (!string.Equals(tokenSub, options.Subject, StringComparison.Ordinal))
          throw new SecurityTokenException($"jwt subject invalid. expected: {options.Subject}");
      }

      if (effectiveMaxAge is not null)
      {
        if (!claims.TryGetPropertyValue("iat", out var iatNode) || !TryGetNumericNode(iatNode, out var iat))
          throw new SecurityTokenException("iat required when maxAge is specified");
        var maxAgeTimestamp = ComputeTimespan(effectiveMaxAge, (long)Math.Floor(iat), "maxAge");
        if (now >= maxAgeTimestamp + clockTolerance)
          throw new SecurityTokenExpiredException("maxAge exceeded");
      }
    }
    else
    {
      if (expectedAudiences is not null) throw new SecurityTokenInvalidAudienceException($"jwt audience invalid. expected: {string.Join(" or ", expectedAudiences)}");
      if (expectedIssuers is not null) throw new SecurityTokenInvalidIssuerException($"jwt issuer invalid. expected: {string.Join(',', expectedIssuers)}");
      if (options?.Subject is not null) throw new SecurityTokenException($"jwt subject invalid. expected: {options.Subject}");
      if (effectiveMaxAge is not null) throw new SecurityTokenException("iat required when maxAge is specified");
    }

    if (options?.Complete == true) return decoded;
    decoded.Remove("payload");
    return payload ?? JsonValue.Create(string.Empty)!;
  }

  public JsonNode? Decode(string token, JwtDecodeOptions? options = null)
  {
    if (string.IsNullOrEmpty(token) || !JwsPattern().IsMatch(token)) return null;
    var parts = token.Split('.');
    JsonObject? header;
    try
    {
      var headerBytes = WebEncoders.Base64UrlDecode(parts[0]);
      header = JsonNode.Parse(headerBytes) as JsonObject;
    }
    catch (Exception) { return null; }
    if (header is null) return null;

    string payloadText;
    try { payloadText = Encoding.UTF8.GetString(WebEncoders.Base64UrlDecode(parts[1])); }
    catch (Exception) { return null; }

    JsonNode? payloadNode;
    var isJwtTyp = header["typ"]?.GetValueKind() == JsonValueKind.String && header["typ"]!.GetValue<string>() == "JWT";
    if (isJwtTyp || options?.Json == true)
    {
      payloadNode = JsonNode.Parse(payloadText);
    }
    else
    {
      payloadNode = JsonValue.Create(payloadText);
      try
      {
        var parsed = JsonNode.Parse(payloadText);
        if (parsed is JsonObject or JsonArray) payloadNode = parsed;
      }
      catch (JsonException) { /* keep raw string */ }
    }

    if (options?.Complete == true)
    {
      return new JsonObject
      {
        ["header"] = header,
        ["payload"] = payloadNode,
        ["signature"] = parts[2],
      };
    }
    return payloadNode;
  }
}
