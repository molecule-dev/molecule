using Amazon;
using Amazon.Runtime;
using Amazon.SimpleEmailV2;
using Amazon.Textract;
using Amazon.Translate;
using Molecule.Core;

namespace Molecule.Api;

internal static class AwsRegistration
{
  static string Region(IConfiguration config, string service) => config[$"AWS_{service}_REGION"] is { Length: > 0 } r ? r : service != "SES" && config["AWS_REGION"] is { Length: > 0 } shared ? shared : "us-east-1";
  static T Settings<T>(IConfiguration config, string service) where T : ClientConfig, new()
  {
    string region = Region(config, service);
    var settings = new T();
    if (config[$"AWS_{service}_ENDPOINT"] is { Length: > 0 } url)
    {
      settings.ServiceURL = url; settings.AuthenticationRegion = region;
    }
    else settings.RegionEndpoint = RegionEndpoint.GetBySystemName(region);
    return settings;
  }
  public static void RegisterAws(this IServiceCollection services, IConfiguration config, string provider)
  {
    switch (provider)
    {
      case "translate":
        services.AddSingleton<IAmazonTranslate>(_ => new AmazonTranslateClient(Settings<AmazonTranslateConfig>(config, "TRANSLATE")));
        services.AddBondFactory<ILanguageTranslation>("ai-translation", sp => new AmazonTranslation(sp.GetRequiredService<IAmazonTranslate>(), new AnalyticsApi(sp.GetRequiredService<Bonds>()))); break;
      case "textract":
        services.AddSingleton<IAmazonTextract>(_ => new AmazonTextractClient(Settings<AmazonTextractConfig>(config, "TEXTRACT")));
        services.AddBondFactory<IOcr>("ocr", sp => new TextractOcr(sp.GetRequiredService<IAmazonTextract>(), new AnalyticsApi(sp.GetRequiredService<Bonds>()))); break;
      case "ses":
        services.AddSingleton<IAmazonSimpleEmailServiceV2>(_ => new AmazonSimpleEmailServiceV2Client(Settings<AmazonSimpleEmailServiceV2Config>(config, "SES")));
        services.AddBondFactory<IEmailTransport>("email", sp => new SesTransport(sp.GetRequiredService<IAmazonSimpleEmailServiceV2>(), Region(config, "SES"), new AnalyticsApi(sp.GetRequiredService<Bonds>()))); break;
    }
  }
}
