using Microsoft.Extensions.Configuration;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Net.Http.Headers;
using Molecule.Core;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class OAuthTests
{
  [Fact]
  public async Task PublishedAuthorization()
  {
    var reference = JsonNode.Parse(await Published.Run("authorize.mjs"))!;
    var rows = reference["rows"]!.AsArray();
    Assert.Equal(120, rows.Count);
    var names = new HashSet<string>();
    foreach (var entry in rows)
    {
      var row = entry!;
      var name = row["name"]!.ToString();
      names.Add(name);
      var config = new ConfigurationBuilder().AddInMemoryCollection(row["config"]!.Deserialize<Dictionary<string, string?>>()!).Build();
      var api = new OAuthAuthorization(name, config);
      var args = row["input"]!;
      var observed = new JsonObject();
      try { observed["url"] = api.GetAuthorizeUrl(args["state"]!.ToString(), args["redirectUri"]?.ToString(), args["codeChallenge"]?.ToString(), args["codeChallengeMethod"]?.ToString()); }
      catch (ArgumentException error) { observed["error"] = error.Message; }
      Assert.True(JsonNode.DeepEquals(row["outcome"], observed), $"{name} expected {row["outcome"]} got {observed}");
    }
    Assert.Equal(10, names.Count);
    var file = Path.Combine(Path.GetTempPath(), Guid.NewGuid() + ".db");
    try
    {
      await using var app = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
      {
        builder.UseEnvironment("Development").UseSetting("APP_ORIGIN", "https://app.example").UseSetting("ConnectionStrings:Database", $"Data Source={file};Pooling=False").UseSetting("OAUTH_MICROSOFT_TENANT_ID", "example");
        int i = 0;
        foreach (var name in names)
        {
          var prefix = "OAUTH_" + name.ToUpperInvariant() + "_";
          builder.UseSetting($"injected:{i++}", "@molecule/api-oauth-" + name).UseSetting(prefix + "CLIENT_ID", name == "slack" ? "" : "client +").UseSetting(prefix + "AUTHORIZE_URL", "");
        }
      });
      using var client = app.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
      var paths = reference["paths"]!.AsArray();
      Assert.Equal(15, paths.Count);
      var states = new HashSet<string>();
      foreach (var row in paths)
      {
        var response = await client.GetAsync("/api/users/oauth/" + row!["provider"] + "?redirect_to=" + Uri.EscapeDataString(row["redirect_to"]!.ToString()));
        var expected = row["response"]!;
        Assert.Equal(expected["statusCode"]!.GetValue<int>(), (int)response.StatusCode);
        string? state = null, verifier = null;
        var observed = new JsonObject();
        if (response.Headers.TryGetValues("Set-Cookie", out var values))
        {
          foreach (var header in values)
          {
            var cookie = SetCookieHeaderValue.Parse(header);
            var name = cookie.Name.ToString();
            var value = Uri.UnescapeDataString(cookie.Value.ToString());
            if (name == "oauth_state") { Assert.Matches("^[a-f0-9]{64}$", value); Assert.True(states.Add(value)); state = value; value = "STATE"; }
            if (name == "oauth_verifier") { Assert.Matches("^[a-zA-Z0-9_-]{43}$", value); verifier = value; value = "VERIFIER"; }
            observed[name] = JsonSerializer.SerializeToNode(new { value, options = new { secure = cookie.Secure, httpOnly = cookie.HttpOnly, sameSite = cookie.SameSite.ToString().ToLowerInvariant(), path = cookie.Path.ToString(), maxAge = cookie.MaxAge!.Value.TotalMilliseconds } });
          }
        }
        Assert.True(JsonNode.DeepEquals(row["cookies"], observed));
        if (expected["headers"] != null)
        {
          var challenge = WebEncoders.Base64UrlEncode(SHA256.HashData(Encoding.ASCII.GetBytes(verifier!)));
          Assert.Equal(expected["headers"]!["Location"]!.ToString().Replace("STATE", state).Replace("CHALLENGE", challenge), response.Headers.Location!.OriginalString);
          Assert.Empty(await response.Content.ReadAsByteArrayAsync());
        }
        else Assert.True(JsonNode.DeepEquals(expected["body"], await response.Content.ReadFromJsonAsync<JsonNode>()));
      }
    }
    finally { File.Delete(file); }
  }
}
