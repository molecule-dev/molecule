using System.Net.Http.Json;
using System.Net;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class VendorTests
{
  private sealed class Capture : HttpMessageHandler
  {
    public HttpStatusCode Status { get; set; } = HttpStatusCode.OK;
    public string? Host { get; private set; }
    public string? Body { get; private set; }
    public string? Scheme { get; private set; }
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
      Host = request.RequestUri!.Host;
      Body = request.Content == null ? null : await request.Content.ReadAsStringAsync(cancel);
      Scheme = request.Headers.Authorization?.Scheme;
      return new HttpResponseMessage(Status) { Content = JsonContent.Create(new { fixture = "returned" }) };
    }
  }

  [Theory]
  [InlineData("emails-sendgrid", "api.sendgrid.com")]
  [InlineData("emails-mailgun", "api.mailgun.net")]
  [InlineData("analytics-posthog", "us.i.posthog.com")]
  [InlineData("analytics-mixpanel", "api.mixpanel.com")]
  [InlineData("secrets-doppler", "api.doppler.com")]
  [InlineData("secrets-env", null)]
  public async Task ProviderWireFormats(string package, string? host)
  {
    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
      ["injected:0"] = "@molecule/api-" + package,
      ["MAILGUN_DOMAIN"] = "example.test",
      ["MAILGUN_API_KEY"] = "fixture",
      ["SENDGRID_API_KEY"] = "fixture",
      ["SENDGRID_TEST_MODE"] = "true",
      ["POSTHOG_API_KEY"] = "fixture",
      ["MIXPANEL_TOKEN"] = "fixture",
      ["POSTHOG_FLUSH_AT"] = "1",
      ["DOPPLER_CACHE_TTL_MS"] = "0", // Force each denial probe to reach the fake handler.
      ["DOPPLER_TOKEN"] = "fixture"
    }).Build();
    using var capture = new Capture();
    using var http = new HttpClient(capture);
    await using var container = new ServiceCollection().AddSingleton<IConfiguration>(config).AddMolecule()
        .AddProviders(config).AddSingleton(http).BuildServiceProvider();
    var bonds = container.GetRequiredService<Bonds>();
    if (package.StartsWith("emails-"))
    {
      var email = bonds.Require<IEmailTransport>("email");
      await email.SendAsync(new("from@example.test", "to@example.test", "Subject", "Body"));
      if (package == "emails-sendgrid")
      {
        Assert.Equal("Bearer", capture.Scheme);
        using var data = JsonDocument.Parse(capture.Body!);
        Assert.Equal("to@example.test", data.RootElement.GetProperty("personalizations")[0].GetProperty("to")[0].GetProperty("email").GetString());
        Assert.True(data.RootElement.GetProperty("mail_settings").GetProperty("sandbox_mode").GetProperty("enable").GetBoolean());
      }
      else
      {
        Assert.Equal("Basic", capture.Scheme);
        Assert.Contains("to@example.test", capture.Body);
      }
      capture.Status = HttpStatusCode.BadRequest;
      await Assert.ThrowsAnyAsync<HttpRequestException>(() => email.SendAsync(new("a", "b", "c", "d")));
    }
    else if (package.StartsWith("analytics-"))
    {
      await bonds.Require<IAnalytics>("analytics").TrackAsync("signup", "person", new Dictionary<string, object> { { "method", "password" } });
      using var data = JsonDocument.Parse(capture.Body!);
      var record = package == "analytics-posthog" ? data.RootElement.GetProperty("batch")[0] : data.RootElement[0];
      Assert.Equal("signup", record.GetProperty("event").GetString());
      Assert.Equal("password", record.GetProperty("properties").GetProperty("method").GetString());
    }
    else
    {
      var secrets = bonds.Require<ISecrets>("secrets");
      if (package == "secrets-env") Assert.Equal(Environment.GetEnvironmentVariable("PATH"), await secrets.GetAsync("PATH"));
      else
      {
        Assert.Equal("returned", await secrets.GetAsync("fixture"));
        capture.Status = HttpStatusCode.Forbidden;
        await Assert.ThrowsAsync<HttpRequestException>(() => secrets.GetAsync("PATH"));
        capture.Status = HttpStatusCode.BadGateway;
        await Assert.ThrowsAsync<HttpRequestException>(() => secrets.GetAsync("PATH"));
      }
    }
    Assert.Equal(host, capture.Host);
  }
}
