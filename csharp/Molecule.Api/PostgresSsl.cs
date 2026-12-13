using Microsoft.AspNetCore.WebUtilities;
using Molecule.Core;
using Npgsql;

namespace Molecule.Api;

public sealed record PostgresSslOption(bool Enabled, bool RejectUnauthorized = true, string? Ca = null);

public sealed class PostgresSslState
{
  int warned;
  public bool TryMarkWarned() => Interlocked.CompareExchange(ref warned, 1, 0) == 0;
  public void Reset() => Interlocked.Exchange(ref warned, 0);
}

public static class PostgresSsl
{
  const string DefaultDbName = "myapp";
  static readonly PostgresSslState DefaultState = new();

  public static void ResetWarningForTests() => DefaultState.Reset();

  public static bool IsLocalUrl(string url) =>
    url.Contains("sslmode=disable", StringComparison.Ordinal) ||
    url.Contains("localhost", StringComparison.Ordinal) ||
    url.Contains("127.0.0.1", StringComparison.Ordinal) ||
    url.StartsWith("postgres:///", StringComparison.Ordinal) ||
    url.StartsWith("postgresql:///", StringComparison.Ordinal);

  public static PostgresSslOption DeriveSsl(
    string databaseUrl,
    Func<string, string?>? env = null,
    ILogSink? logger = null,
    PostgresSslState? state = null)
  {
    if (IsLocalUrl(databaseUrl)) return new(false, false);

    var readEnv = env ?? Environment.GetEnvironmentVariable;
    var log = logger ?? new ConsoleLogger();

    var caPath = readEnv("PGSSLROOTCERT");
    if (!string.IsNullOrEmpty(caPath))
    {
      try
      {
        return new(true, true, File.ReadAllText(caPath));
      }
      catch (Exception error)
      {
        log.Write(
          Severity.Error,
          $"Could not read PGSSLROOTCERT ({caPath}); falling back to system CA verification.",
          new { error });
      }
    }

    var optedOut =
      string.Equals(readEnv("DATABASE_SSL_REJECT_UNAUTHORIZED"), "false", StringComparison.Ordinal) ||
      databaseUrl.Contains("sslmode=no-verify", StringComparison.Ordinal);
    if (optedOut)
    {
      if ((state ?? DefaultState).TryMarkWarned())
      {
        log.Write(
          Severity.Warn,
          "Database TLS certificate verification is DISABLED " +
          "(DATABASE_SSL_REJECT_UNAUTHORIZED=false or sslmode=no-verify). The " +
          "connection is vulnerable to man-in-the-middle interception of the " +
          "connection-string credentials and all query data. For a private-CA " +
          "managed provider set PGSSLROOTCERT to the CA bundle instead of " +
          "disabling verification.");
      }
      return new(true, false);
    }

    return new(true, true);
  }

  public static string DeriveDbName(string databaseUrl)
  {
    if (Uri.TryCreate(databaseUrl, UriKind.Absolute, out var uri) && uri.Scheme is "postgres" or "postgresql")
    {
      var name = Uri.UnescapeDataString(uri.AbsolutePath.TrimStart('/'));
      return string.IsNullOrEmpty(name) ? DefaultDbName : name;
    }
    if (databaseUrl.Contains('='))
    {
      try
      {
        var builder = new NpgsqlConnectionStringBuilder(databaseUrl);
        if (!string.IsNullOrEmpty(builder.Database)) return builder.Database;
      }
      catch (ArgumentException) { }
    }
    return DefaultDbName;
  }

  public static string FormatSafeTarget(string databaseUrl)
  {
    if (Uri.TryCreate(databaseUrl, UriKind.Absolute, out var uri) && uri.Scheme is "postgres" or "postgresql")
    {
      var host = uri.Port > 0 ? $"{uri.Host}:{uri.Port}" : uri.Host;
      return $"DATABASE_URL ({host}{uri.AbsolutePath})";
    }
    return "DATABASE_URL";
  }

  public static NpgsqlConnectionStringBuilder BuildConnectionStringBuilder(
    string urlOrConnectionString,
    PostgresSslOption? ssl = null,
    string? caPath = null)
  {
    NpgsqlConnectionStringBuilder builder;
    if (urlOrConnectionString.StartsWith("postgres://", StringComparison.OrdinalIgnoreCase) ||
        urlOrConnectionString.StartsWith("postgresql://", StringComparison.OrdinalIgnoreCase))
    {
      var uri = new Uri(urlOrConnectionString);
      builder = new NpgsqlConnectionStringBuilder();
      if (!string.IsNullOrEmpty(uri.Host)) builder.Host = uri.Host;
      if (uri.Port > 0) builder.Port = uri.Port;
      var db = Uri.UnescapeDataString(uri.AbsolutePath.TrimStart('/'));
      if (!string.IsNullOrEmpty(db)) builder.Database = db;
      if (!string.IsNullOrEmpty(uri.UserInfo))
      {
        var colon = uri.UserInfo.IndexOf(':');
        if (colon < 0)
        {
          builder.Username = Uri.UnescapeDataString(uri.UserInfo);
        }
        else
        {
          builder.Username = Uri.UnescapeDataString(uri.UserInfo[..colon]);
          builder.Password = Uri.UnescapeDataString(uri.UserInfo[(colon + 1)..]);
        }
      }
      if (!string.IsNullOrEmpty(uri.Query))
      {
        var query = QueryHelpers.ParseQuery(uri.Query);
        if (query.TryGetValue("host", out var qHost) && !string.IsNullOrEmpty(qHost.ToString()))
          builder.Host = qHost.ToString();
        if (query.TryGetValue("search_path", out var searchPath) && !string.IsNullOrEmpty(searchPath.ToString()))
          builder.SearchPath = searchPath.ToString();
        if (query.TryGetValue("sslmode", out var mode))
        {
          builder.SslMode = mode.ToString().ToLowerInvariant() switch
          {
            "disable" => SslMode.Disable,
            "allow" => SslMode.Allow,
            "prefer" => SslMode.Prefer,
            "require" or "no-verify" => SslMode.Require,
            "verify-ca" => SslMode.VerifyCA,
            "verify-full" => SslMode.VerifyFull,
            _ => builder.SslMode
          };
        }
      }
    }
    else
    {
      builder = new NpgsqlConnectionStringBuilder(urlOrConnectionString);
    }

    if (ssl != null)
    {
      if (!ssl.Enabled)
      {
        builder.SslMode = SslMode.Disable;
      }
      else if (!ssl.RejectUnauthorized)
      {
        builder.SslMode = SslMode.Require;
      }
      else
      {
        builder.SslMode = SslMode.VerifyFull;
        if (!string.IsNullOrEmpty(caPath)) builder.RootCertificate = caPath;
      }
    }

    return builder;
  }

  public static string BuildAdminConnectionString(
    string urlOrConnectionString,
    PostgresSslOption? ssl = null,
    string? caPath = null)
  {
    var builder = BuildConnectionStringBuilder(urlOrConnectionString, ssl, caPath);
    builder.Database = "postgres";
    return builder.ConnectionString;
  }
}
