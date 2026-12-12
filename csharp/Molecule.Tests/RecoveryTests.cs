using System.Text.Json;
using System.Security.Cryptography;
using System.Text;
using Molecule.Core;
using System.Net;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Routing;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Microsoft.EntityFrameworkCore;
using Npgsql;
using System.Net.Http.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class RecoveryTests
{
  [Fact]
  public async Task PublishedAccountRecovery()
    => await WithAccountStores(Compare);
  internal static async Task WithAccountStores(Func<string, string, Task> run)
  {
    var dir = Directory.CreateTempSubdirectory("mol-recovery-");
    try
    {
      await run("sqlite", $"Data Source={dir.FullName}/test.db;Pooling=False");
      if (Environment.GetEnvironmentVariable("MOLECULE_TEST_POSTGRES") is { } connection)
      {
        var schema = "recovery_" + Guid.NewGuid().ToString("N");
        await using var db = new NpgsqlConnection(connection);
        await db.OpenAsync();
        await using var create = new NpgsqlCommand("CREATE SCHEMA " + schema, db);
        await create.ExecuteNonQueryAsync();
        try
        {
          var configured = new NpgsqlConnectionStringBuilder(connection) { Pooling = false, SearchPath = schema };
          await run("postgresql", configured.ConnectionString);
        }
        finally
        {
          await using var drop = new NpgsqlCommand("DROP SCHEMA " + schema + " CASCADE", db);
          await drop.ExecuteNonQueryAsync();
        }
      }
    }
    finally { dir.Delete(true); }
  }
  private sealed class Outbox : IEmailTransport
  {
    public readonly List<EmailMessage> Messages = [];
    public Task SendAsync(Mail mail, CancellationToken cancel = default) => throw new NotSupportedException();
    public Task<EmailSendResult> SendMail(EmailMessage message)
    {
      Messages.Add(message);
      return Task.FromResult(new EmailSendResult([message.To.Single().Address], []));
    }
    public string Token() => Regex.Match(Messages.Last().Text!, "[0-9a-f]{64}").Value;
  }

  private static async Task Compare(string provider, string connection)
  {
    await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
      builder.UseEnvironment("Development").UseSetting("DatabaseProvider", provider)
      .UseSetting("ConnectionStrings:Database", connection).UseSetting("APP_NAME", "Portal")
      .UseSetting("SITE_ORIGIN", "https://app.example.org"));
    using var client = application.CreateClient();
    using var peer = application.CreateClient();
    const string root = "/api/users";
    const string email = "case+1@example.org";
    var password = Guid.NewGuid().ToString();
    var signup = await client.PostAsJsonAsync(root, new { email, password });
    signup.EnsureSuccessStatusCode();
    var id = (await signup.Content.ReadFromJsonAsync<JsonNode>())!["user"]!["id"]!.ToString();
    var reference = JsonNode.Parse((await Published.Run("recovery.mjs")).Replace("23585ffb-90cd-434f-a9e6-44064ef69aa5", id))!;
    var outbox = new Outbox();
    var cases = reference["result"]!.AsArray();
    Assert.Equal(15, cases.Count);
    var token = "TOKEN";
    for (int i = 0; i < cases.Count; i++)
    {
      if (i == 2) application.Services.GetRequiredService<Bonds>().Bond("email", outbox);
      if (i == 3) Assert.Empty(outbox.Messages);
      var entry = cases[i]!;
      var data = JsonNode.Parse(entry["body"]!.ToJsonString().Replace("TOKEN", token));
      if (entry["name"]!.ToString() == "del")
      {
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync(root + "/me")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(root + "/log-in", new { email, password })).StatusCode);
        password = "replacement";
        (await client.PostAsJsonAsync(root + "/log-in", new { email, password })).EnsureSuccessStatusCode();
        (await peer.PostAsJsonAsync(root + "/log-in", new { email, password })).EnsureSuccessStatusCode();
        await ChallengeExpiryAndReuse();
      }
      var response = entry["name"]!.ToString() switch
      {
        "del" => await client.DeleteAsync(root + "/" + id),
        "forgotPassword" => await client.PostAsJsonAsync(root + "/forgot-password", data),
        _ => await client.PostAsJsonAsync(root + "/reset-password", data)
      };
      var actual = await response.Content.ReadFromJsonAsync<JsonNode>();
      Assert.Equal(entry["statusCode"]!.GetValue<int>(), (int)response.StatusCode);
      Assert.True(JsonNode.DeepEquals(entry["response"], actual), $"Case {i}: expected {entry["response"]}, received {actual}");
      if (i == 3)
      {
        var m = Assert.Single(outbox.Messages);
        token = outbox.Token();
        Assert.Equal(64, token.Length);
        var message = JsonSerializer.SerializeToNode(new { from = m.From.Address, to = m.To.Single().Address, m.Subject, m.SubjectKey, m.Text, m.TextKey, m.Html, m.HtmlKey }, JsonSerializerOptions.Web);
        Assert.True(JsonNode.DeepEquals(reference["message"], JsonNode.Parse(message!.ToJsonString().Replace(token, "TOKEN"))));
        using var scope = application.Services.CreateScope();
        var row = await scope.ServiceProvider.GetRequiredService<Store>().Recoveries.SingleAsync();
        Assert.Equal(Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(token))), row.Digest);
      }
    }
    Assert.Equal(HttpStatusCode.Unauthorized, (await peer.GetAsync(root + "/me")).StatusCode);
    Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync(root + "/me")).StatusCode);
    Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(root + "/log-in", new { email, password })).StatusCode);

    async Task ChallengeExpiryAndReuse()
    {
      async Task<string> Request()
      {
        (await client.PostAsJsonAsync(root + "/forgot-password", new { email })).EnsureSuccessStatusCode();
        return outbox.Token();
      }
      Task<HttpResponseMessage> Reset(string value) => client.PostAsJsonAsync(root + "/reset-password", new { token = value, password = "final-password" });
      var previous = await Request();
      var current = await Request();
      Assert.NotEqual(previous, current);
      Assert.Equal(HttpStatusCode.Unauthorized, (await Reset(previous)).StatusCode);
      using var scope = application.Services.CreateScope();
      var store = scope.ServiceProvider.GetRequiredService<Store>();
      foreach (var hours in new[] { -2, 1 })
      {
        var stamp = DateTime.UtcNow.AddHours(hours);
        await store.Recoveries.ExecuteUpdateAsync(s => s.SetProperty(r => r.Issued, stamp));
        Assert.Equal(HttpStatusCode.Unauthorized, (await Reset(current)).StatusCode);
      }
      current = await Request();
      var raced = await Task.WhenAll(Reset(current), Reset(current));
      Assert.Equal([200, 401], raced.Select(r => (int)r.StatusCode).Order().ToArray());
      Assert.Equal(HttpStatusCode.Unauthorized, (await peer.GetAsync(root + "/me")).StatusCode);
      password = "final-password";
      foreach (var session in new[] { client, peer }) (await session.PostAsJsonAsync(root + "/log-in", new { email, password })).EnsureSuccessStatusCode();
      await Request();
    }
  }
}
