using Amazon;
using Amazon.Runtime;
using Amazon.SimpleEmailV2;
using Amazon.Textract;
using Amazon.Translate;
using Molecule.Core;
using System.Globalization;
using System.Net;

namespace Molecule.Api;

public static class AwsRegistration
{
  public static string ResolveRegion(IConfiguration config, string service) =>
    config[$"AWS_{service}_REGION"] is { Length: > 0 } r
      ? r
      : service != "SES" && config["AWS_REGION"] is { Length: > 0 } shared
        ? shared
        : "us-east-1";

  static bool MatchesNoProxy(Uri target, string? noProxy)
  {
    if (string.IsNullOrWhiteSpace(noProxy)) return false;
    foreach (var raw in noProxy.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
    {
      if (raw == "*") return true;
      var entry = raw;
      int? requiredPort = null;
      var colon = entry.LastIndexOf(':');
      if (colon > 0 && int.TryParse(entry[(colon + 1)..], NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedPort))
      {
        requiredPort = parsedPort;
        entry = entry[..colon];
      }
      if (requiredPort.HasValue && target.Port != requiredPort.Value) continue;
      var host = entry.TrimStart('*').TrimStart('.');
      if (host.Length == 0) continue;
      if (target.Host.Equals(host, StringComparison.OrdinalIgnoreCase) ||
        target.Host.EndsWith("." + host, StringComparison.OrdinalIgnoreCase))
        return true;
    }
    return false;
  }

  public static Uri? ResolveProxy(IConfiguration config, string targetUrl)
  {
    if (!Uri.TryCreate(targetUrl, UriKind.Absolute, out var target)) return null;
    if (MatchesNoProxy(target, config["NO_PROXY"])) return null;
    var rawProxy = target.Scheme.Equals("https", StringComparison.OrdinalIgnoreCase)
      ? (config["HTTPS_PROXY"] is { Length: > 0 } https ? https : config["ALL_PROXY"])
      : target.Scheme.Equals("http", StringComparison.OrdinalIgnoreCase)
        ? (config["HTTP_PROXY"] is { Length: > 0 } http ? http : config["ALL_PROXY"])
        : config["ALL_PROXY"];
    if (string.IsNullOrWhiteSpace(rawProxy)) return null;
    var candidate = rawProxy.Contains("://", StringComparison.Ordinal) ? rawProxy.Trim() : "http://" + rawProxy.Trim();
    return Uri.TryCreate(candidate, UriKind.Absolute, out var proxyUri) ? proxyUri : null;
  }

  public static T CreateClientConfig<T>(IConfiguration config, string service) where T : ClientConfig, new()
  {
    string region = ResolveRegion(config, service);
    var settings = new T();
    var endpoint = config[$"AWS_{service}_ENDPOINT"];
    if (endpoint is { Length: > 0 } url)
    {
      settings.ServiceURL = url;
      settings.AuthenticationRegion = region;
    }
    else settings.RegionEndpoint = RegionEndpoint.GetBySystemName(region);

    var serviceHost = service switch
    {
      "SES" => "email",
      "TRANSLATE" => "translate",
      "TEXTRACT" => "textract",
      _ => service.ToLowerInvariant()
    };
    var targetUrl = endpoint is { Length: > 0 } custom ? custom : $"https://{serviceHost}.{region}.amazonaws.com";
    if (ResolveProxy(config, targetUrl) is { } proxyUri)
    {
      var webProxy = new WebProxy(proxyUri);
      if (!string.IsNullOrEmpty(proxyUri.UserInfo))
      {
        var parts = proxyUri.UserInfo.Split(':', 2);
        webProxy.Credentials = new NetworkCredential(Uri.UnescapeDataString(parts[0]), parts.Length > 1 ? Uri.UnescapeDataString(parts[1]) : "");
      }
      settings.SetWebProxy(webProxy);
    }
    return settings;
  }

  public static void RegisterAws(this IServiceCollection services, IConfiguration config, string provider)
  {
    switch (provider)
    {
      case "translate":
        services.AddSingleton<IAmazonTranslate>(_ => new AmazonTranslateClient(CreateClientConfig<AmazonTranslateConfig>(config, "TRANSLATE")));
        services.AddBondFactory<ILanguageTranslation>("ai-translation", sp => new AmazonTranslation(sp.GetRequiredService<IAmazonTranslate>(), new AnalyticsApi(sp.GetRequiredService<Bonds>()))); break;
      case "textract":
        services.AddSingleton<IAmazonTextract>(_ => new AmazonTextractClient(CreateClientConfig<AmazonTextractConfig>(config, "TEXTRACT")));
        services.AddBondFactory<IOcr>("ocr", sp => new TextractOcr(sp.GetRequiredService<IAmazonTextract>(), new AnalyticsApi(sp.GetRequiredService<Bonds>()))); break;
      case "ses":
        services.AddSingleton<IAmazonSimpleEmailServiceV2>(_ => new AmazonSimpleEmailServiceV2Client(CreateClientConfig<AmazonSimpleEmailServiceV2Config>(config, "SES")));
        services.AddBondFactory<IEmailTransport>("email", sp => new SesTransport(sp.GetRequiredService<IAmazonSimpleEmailServiceV2>(), ResolveRegion(config, "SES"), new AnalyticsApi(sp.GetRequiredService<Bonds>()))); break;
    }
  }
}
