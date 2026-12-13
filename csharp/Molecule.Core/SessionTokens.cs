using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed record SessionClaims(Guid Id, Guid UserId, Guid DeviceId);
public interface ISessionTokens
{
  string Sign(SessionClaims claims, DateTimeOffset issued, DateTimeOffset expires);
  Task<SessionClaims?> VerifyAsync(string token);
}

public sealed record JwtSignOptions(
  string? Algorithm = null,
  object? ExpiresIn = null,
  object? NotBefore = null,
  object? Audience = null,
  string? Issuer = null,
  string? Subject = null,
  string? JwtId = null,
  string? KeyId = null,
  IReadOnlyDictionary<string, object?>? Header = null);

public sealed record JwtVerifyOptions(
  string[]? Algorithms = null,
  object? Audience = null,
  object? Issuer = null,
  string? Subject = null,
  double? ClockTolerance = null,
  object? MaxAge = null,
  bool? Complete = null,
  bool? IgnoreExpiration = null,
  bool? IgnoreNotBefore = null);

public sealed record JwtDecodeOptions(bool Complete = false, bool Json = false);

public interface IJwtProvider
{
  string Sign(JsonObject payload, JwtSignOptions? options = null, string? privateKey = null);
  JsonNode Verify(string token, JwtVerifyOptions? options = null, string? publicKey = null);
  JsonNode? Decode(string token, JwtDecodeOptions? options = null);
}

public interface IAsyncJwtProvider
{
  Task<string> SignAsync(JsonObject payload);
  Task<JsonObject> VerifyAsync(string token);
  JsonObject? Decode(string token);
}

public sealed record JwtKeyPair(string PublicKey, string PrivateKey);

public static class JwtKeyManager
{
  public static readonly string[] ValidAlgorithms =
  [
    "RS256", "RS384", "RS512",
    "HS256", "HS384", "HS512",
    "ES256", "ES384", "ES512",
    "PS256", "PS384", "PS512",
  ];

  public const long DefaultExpiresTime = 604800;
  public const long DefaultRefreshTime = 3600;

  public static bool IsValidAlgorithm(string? algorithm) =>
    !string.IsNullOrEmpty(algorithm) && ValidAlgorithms.Contains(algorithm, StringComparer.Ordinal);

  public static string ResolveAlgorithm(string? raw, ILogSink? logger = null)
  {
    if (string.IsNullOrEmpty(raw)) return "RS256";
    if (IsValidAlgorithm(raw)) return raw;
    logger?.Write(
      Severity.Warn,
      $"JWT_ALGORITHM is set to \"{raw}\", which is not a supported JWT algorithm. " +
      $"Falling back to RS256. Supported values: {string.Join(", ", ValidAlgorithms)}.");
    return "RS256";
  }

  public static long ResolveExpiresTime(string? raw) => ParsePositiveNumber(raw, DefaultExpiresTime);
  public static long ResolveRefreshTime(string? raw) => ParsePositiveNumber(raw, DefaultRefreshTime);

  private static long ParsePositiveNumber(string? raw, long fallback)
  {
    if (string.IsNullOrWhiteSpace(raw)) return fallback;
    if (double.TryParse(raw.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed)
      && double.IsFinite(parsed) && parsed != 0)
      return (long)parsed;
    return fallback;
  }

  public static JwtKeyPair GenerateKeyPair()
  {
    using var rsa = RSA.Create(2048);
    return new(rsa.ExportSubjectPublicKeyInfoPem(), rsa.ExportPkcs8PrivateKeyPem());
  }

  public static void WriteKeys(string outputPath, ILogSink? logger = null)
  {
    try
    {
      var pair = GenerateKeyPair();
      if (!Directory.Exists(outputPath))
      {
        if (OperatingSystem.IsWindows()) Directory.CreateDirectory(outputPath);
        else Directory.CreateDirectory(outputPath, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
      }
      var privateFile = Path.Combine(outputPath, "jwt_private_key.pem");
      var publicFile = Path.Combine(outputPath, "jwt_public_key.pem");
      if (OperatingSystem.IsWindows())
      {
        File.WriteAllText(privateFile, pair.PrivateKey);
      }
      else
      {
        var opts = new FileStreamOptions
        {
          Mode = FileMode.Create,
          Access = FileAccess.Write,
          Share = FileShare.None,
          UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite,
        };
        using (var stream = new FileStream(privateFile, opts))
          stream.Write(System.Text.Encoding.UTF8.GetBytes(pair.PrivateKey));
        try { File.SetUnixFileMode(privateFile, UnixFileMode.UserRead | UnixFileMode.UserWrite); }
        catch (Exception) { /* best-effort on filesystems without chmod */ }
      }
      File.WriteAllText(publicFile, pair.PublicKey);
      logger?.Write(Severity.Info, "JWT key pair successfully written to disk.");
    }
    catch (Exception error)
    {
      logger?.Write(Severity.Error, "Error writing JWT key pair:", error);
    }
  }

  public static string NormalizePem(string value)
  {
    if (value.Contains("\\n", StringComparison.Ordinal) && !value.Contains('\n'))
      return value.Replace("\\n", "\n", StringComparison.Ordinal);
    return value;
  }

  public static string? DerivePublicKey(string privateKeyPem, ILogSink? logger = null)
  {
    try
    {
      using var rsa = RSA.Create();
      rsa.ImportFromPem(privateKeyPem);
      return rsa.ExportSubjectPublicKeyInfoPem();
    }
    catch (Exception)
    {
      try
      {
        using var ecdsa = ECDsa.Create();
        ecdsa.ImportFromPem(privateKeyPem);
        return ecdsa.ExportSubjectPublicKeyInfoPem();
      }
      catch (Exception error)
      {
        logger?.Write(
          Severity.Error,
          "JWT_PRIVATE_KEY is set but a public key could not be derived from it — the PEM is likely malformed:",
          error);
        return null;
      }
    }
  }

  public static JwtKeyPair LoadKeys(Func<string, string?> env, string? workingDirectory = null, ILogSink? logger = null)
  {
    var nodeEnv = env("NODE_ENV") is { Length: > 0 } e ? e : "development";
    var cwd = workingDirectory ?? Directory.GetCurrentDirectory();
    var keysDir = env("JWT_KEYS_DIR") is { Length: > 0 } configured
      ? Path.GetFullPath(configured, cwd)
      : Path.Combine(cwd, ".keys");
    var keysPath = Path.Combine(keysDir, nodeEnv);
    var privateKeyPath = Path.Combine(keysPath, "jwt_private_key.pem");
    var publicKeyPath = Path.Combine(keysPath, "jwt_public_key.pem");

    var envPrivateKey = env("JWT_PRIVATE_KEY") is { Length: > 0 } priv ? NormalizePem(priv) : null;
    var envPublicKey = env("JWT_PUBLIC_KEY") is { Length: > 0 } pub ? NormalizePem(pub) : null;

    if (envPrivateKey == null)
    {
      if (!File.Exists(privateKeyPath) || !File.Exists(publicKeyPath))
      {
        if (string.Equals(nodeEnv, "production", StringComparison.Ordinal))
        {
          throw new InvalidOperationException(
            $"JWT_PRIVATE_KEY is required in production (or mount persistent PEM files in {keysPath}). Refusing to auto-generate ephemeral production keys.");
        }
        WriteKeys(keysPath, logger);
      }
    }

    if (envPublicKey != null && envPrivateKey == null)
    {
      logger?.Write(
        Severity.Warn,
        "JWT_PUBLIC_KEY is set but JWT_PRIVATE_KEY is not. The private key will be loaded/generated " +
        "from disk, so tokens signed by THIS process will NOT verify against JWT_PUBLIC_KEY. " +
        "Set both env vars (or neither) unless this deployment only verifies tokens.");
    }

    var resolvedPrivate = envPrivateKey
      ?? (File.Exists(privateKeyPath) ? File.ReadAllText(privateKeyPath) : null)
      ?? throw new InvalidOperationException("JWT private key not found. Set JWT_PRIVATE_KEY env var or ensure key files exist.");

    var resolvedPublic = envPublicKey
      ?? (envPrivateKey != null ? DerivePublicKey(envPrivateKey, logger) : null)
      ?? (File.Exists(publicKeyPath) ? File.ReadAllText(publicKeyPath) : null)
      ?? throw new InvalidOperationException("JWT public key not found. Set JWT_PUBLIC_KEY env var or ensure key files exist.");

    return new(resolvedPublic, resolvedPrivate);
  }
}

public sealed class JwtApi
{
  private const string BondType = "jwt";
  private readonly Bonds bonds;
  private readonly Func<string, string?> env;
  private readonly string? workingDirectory;
  private readonly ILogSink logger;
  private JwtKeyPair? keys;

  public JwtApi(
    Bonds bonds,
    Func<string, string?>? env = null,
    string? workingDirectory = null,
    ILogSink? logger = null,
    bool eagerKeys = false)
  {
    this.bonds = bonds;
    this.env = env ?? Environment.GetEnvironmentVariable;
    this.workingDirectory = workingDirectory;
    this.logger = logger ?? bonds.GetLogger();
    bonds.ExpectBond(BondType);
    Algorithm = JwtKeyManager.ResolveAlgorithm(this.env("JWT_ALGORITHM"), this.logger);
    ExpiresTime = JwtKeyManager.ResolveExpiresTime(this.env("JWT_EXPIRES_TIME"));
    RefreshTime = JwtKeyManager.ResolveRefreshTime(this.env("JWT_REFRESH_TIME"));
    if (eagerKeys) keys = JwtKeyManager.LoadKeys(this.env, this.workingDirectory, this.logger);
    Session = new(bonds, this);
  }

  public string Algorithm { get; }
  public long ExpiresTime { get; }
  public long RefreshTime { get; }
  public JwtSessionApi Session { get; }

  public JwtKeyPair Keys => keys ??= JwtKeyManager.LoadKeys(env, workingDirectory, logger);
  public string PrivateKey => Keys.PrivateKey;
  public string PublicKey => Keys.PublicKey;

  public void SetProvider(IJwtProvider provider) => bonds.Bond(BondType, provider);
  public IJwtProvider GetProvider() => bonds.Require<IJwtProvider>(BondType);
  public bool HasProvider() => bonds.IsBonded(BondType);

  public string Sign(JsonObject payload, JwtSignOptions? options = null, string? privateKey = null)
  {
    var merged = options is null
      ? new JwtSignOptions(Algorithm: Algorithm, ExpiresIn: ExpiresTime)
      : options with
      {
        Algorithm = options.Algorithm ?? Algorithm,
        ExpiresIn = options.ExpiresIn ?? ExpiresTime,
      };
    return GetProvider().Sign(payload, merged, privateKey ?? PrivateKey);
  }

  public JsonNode Verify(string token, JwtVerifyOptions? options = null, string? publicKey = null)
  {
    var merged = options is null
      ? new JwtVerifyOptions(Algorithms: [Algorithm])
      : options with { Algorithms = options.Algorithms ?? [Algorithm] };
    return GetProvider().Verify(token, merged, publicKey ?? PublicKey);
  }

  public JsonNode? Decode(string token, JwtDecodeOptions? options = null) =>
    GetProvider().Decode(token, options);
}

public sealed class JwtSessionApi
{
  private const string Category = "jwt";
  private readonly Bonds bonds;
  private JwtApi? legacy;

  public JwtSessionApi(Bonds bonds, JwtApi? legacy = null)
  {
    this.bonds = bonds;
    this.legacy = legacy;
  }

  public void BindLegacyOperations(JwtApi operations) => legacy = operations;

  private JwtApi LegacyOperations() =>
    legacy ?? throw new InvalidOperationException("Load the synchronous JWT provider before using a session.");

  public void SetAsyncProvider(IAsyncJwtProvider provider) => bonds.Bond(Category, provider);

  public string SignSync(JsonObject payload)
  {
    var provider = bonds.Get<object>(Category);
    if (provider is IAsyncJwtProvider)
      throw new InvalidOperationException("The active JWT provider is asynchronous. Await authorization.setAsync().");
    return LegacyOperations().Sign(payload);
  }

  public Task<string> SignAsync(JsonObject payload)
  {
    var provider = bonds.Get<object>(Category);
    if (provider is IAsyncJwtProvider asyncProvider) return asyncProvider.SignAsync(payload);
    return Task.FromResult(LegacyOperations().Sign(payload));
  }

  public async Task<JsonNode> VerifyAsync(string token)
  {
    var provider = bonds.Get<object>(Category);
    if (provider is IAsyncJwtProvider asyncProvider) return await asyncProvider.VerifyAsync(token);
    return LegacyOperations().Verify(token);
  }

  public Task<JsonNode?> DecodeAsync(string token)
  {
    var provider = bonds.Get<object>(Category);
    if (provider is IAsyncJwtProvider asyncProvider) return Task.FromResult<JsonNode?>(asyncProvider.Decode(token));
    return Task.FromResult(LegacyOperations().Decode(token));
  }
}
