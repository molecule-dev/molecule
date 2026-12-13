using Amazon.Runtime;
using Amazon.Translate;
using Amazon.SimpleEmailV2;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace Molecule.Tests;

/// <summary>Opt-in read-only checks. Never print provider bodies, request headers, or key material.</summary>
public sealed class VendorAccessTests
{
  private static readonly Dictionary<string, (string Key, string Address, string Property)> Endpoints = new()
  {
    ["openai"] = ("OPENAI_API_KEY", "https://api.openai.com/v1/models", "data"),
    ["deepseek"] = ("DEEPSEEK_API_KEY", "https://api.deepseek.com/models", "data"),
    ["xai"] = ("XAI_API_KEY", "https://api.x.ai/v1/models", "data"),
    ["moonshot"] = ("MOONSHOT_API_KEY", "https://api.moonshot.ai/v1/models", "data"),
    ["zhipu"] = ("ZHIPU_API_KEY", "https://api.z.ai/api/paas/v4/models", "data"),
    ["sendgrid"] = ("SENDGRID_API_KEY", "https://api.sendgrid.com/v3/scopes", "scopes"),
    ["mailgun"] = ("MAILGUN_API_KEY", "https://api.mailgun.net/v3/domains/", "domain"),
    ["stripe"] = ("STRIPE_SECRET_KEY", "https://api.stripe.com/v1/account", "object"),
    ["elevenlabs"] = ("ELEVENLABS_API_KEY", "https://api.elevenlabs.io/v1/user", "subscription")
  };

  public static IEnumerable<object[]> Selected()
  {
    if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable("AWS_ACCESS_KEY_ID")) && !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("AWS_SECRET_ACCESS_KEY")))
    {
      yield return ["aws-translate"];
      yield return ["aws-ses"];
    }
    foreach (var name in Endpoints.Keys)
      if (!string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(Endpoints[name].Key)))
        yield return [name];
  }

  private sealed class VendorTheoryAttribute : TheoryAttribute
  {
    public VendorTheoryAttribute()
    {
      if (Environment.GetEnvironmentVariable("MOLECULE_VENDOR_LIVE") != "1") Skip = "Requires opt-in vendor access.";
    }
  }

  [VendorTheory]
  [MemberData(nameof(Selected))]
  public async Task ReadOnlyMetadata(string name)
  {
    if (name is "aws-translate" or "aws-ses")
    {
      using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
      var credentials = new EnvironmentVariablesAWSCredentials();
      try
      {
        if (name == "aws-translate")
        {
          using var translate = new AmazonTranslateClient(credentials, new AmazonTranslateConfig { ServiceURL = "https://translate.us-east-1.amazonaws.com", AuthenticationRegion = "us-east-1", MaxErrorRetry = 0 });
          var languages = await new Molecule.Api.AmazonTranslation(translate).GetSupportedLanguagesAsync(cancel: timeout.Token);
          Assert.Contains(languages, l => l!["language"]!.ToString() == "en");
        }
        else
        {
          using var ses = new AmazonSimpleEmailServiceV2Client(credentials, new AmazonSimpleEmailServiceV2Config { ServiceURL = "https://email.us-east-1.amazonaws.com", AuthenticationRegion = "us-east-1", MaxErrorRetry = 0 });
          var account = await ses.GetAccountAsync(new Amazon.SimpleEmailV2.Model.GetAccountRequest(), timeout.Token);
          Assert.NotNull(account.SendQuota);
        }
      }
      catch (AmazonServiceException e) { throw new InvalidOperationException($"{name} returned HTTP {(int)e.StatusCode} ({e.ErrorCode})"); }
      catch (AmazonClientException) { throw new InvalidOperationException($"{name} client request failed."); }
      return;
    }
    var (key, address, property) = Endpoints[name];
    var secret = Environment.GetEnvironmentVariable(key)!;
    if (name == "mailgun") address += Uri.EscapeDataString(Environment.GetEnvironmentVariable("MAILGUN_DOMAIN") ?? throw new InvalidOperationException("Set MAILGUN_DOMAIN."));
    using var request = new HttpRequestMessage(HttpMethod.Get, address);
    if (name == "mailgun") request.Headers.Authorization = new AuthenticationHeaderValue("Basic", Convert.ToBase64String(Encoding.UTF8.GetBytes("api:" + secret)));
    else if (name == "elevenlabs") request.Headers.Add("xi-api-key", secret);
    else request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", secret);
    using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(30) };
    using var response = await http.SendAsync(request);
    Assert.True(response.IsSuccessStatusCode, $"{name} returned HTTP {(int)response.StatusCode}");
    using var data = JsonDocument.Parse(await response.Content.ReadAsStreamAsync());
    Assert.True(data.RootElement.TryGetProperty(property, out var result), $"{name} response is missing {property}");
    Assert.NotEqual(JsonValueKind.Null, result.ValueKind);
  }
}
