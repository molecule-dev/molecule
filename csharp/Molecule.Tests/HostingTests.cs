using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class HostingTests
{
  private class Email : IInboundEmail
  {
    public Task<JsonElement> ParseWebhookPayload(JsonElement headers, object body) => Task.FromResult(JsonSerializer.SerializeToElement(new { headers, body }));
    public Task<bool> VerifySignature(JsonElement headers, ReadOnlyMemory<byte> body) => Task.FromResult(headers.GetProperty("signature")[0].GetString() == System.Text.Encoding.UTF8.GetString(body.Span));
  }
  private sealed class Reply(bool enabled) : Email, IReplyEmail
  {
    public bool SupportsReply() => enabled;
    public Task<JsonElement> ReplyTo(JsonElement email, JsonElement reply) => Task.FromResult(JsonSerializer.SerializeToElement(new { email, reply }));
  }
  [Fact]
  public async Task PublishedCapabilities()
  {
    var data = JsonNode.Parse(await Published.Run("hosting.mjs"))!;
    var rows = data["rows"]!.AsArray();
    Assert.Equal(312, rows.Count);
    foreach (var entry in rows)
    {
      var input = entry!["input"]!.Deserialize<ModelEndpointSpec>(JsonSerializerOptions.Web)!;
      var caps = entry["caps"]!.Deserialize<HostingCapabilities>(JsonSerializerOptions.Web)!;
      string? error = null;
      try { ModelHosting.AssertDeployable(input, caps, "fixture"); } catch (ArgumentException e) { error = e.Message; }
      Assert.Equal(entry["error"]?.ToString(), error);
    }
    using var services = new ServiceCollection().AddMolecule().BuildServiceProvider();
    var api = services.GetRequiredService<InboundEmails>();
    var headers = data["headers"]!.Deserialize<JsonElement>();
    var email = data["email"]!.Deserialize<JsonElement>();
    var reply = data["reply"]!.Deserialize<JsonElement>();
    static async Task<object> Read(Func<Task<object>> fn) { try { return await fn(); } catch (InvalidOperationException e) { return e.Message; } }
    var trace = new JsonArray();
    foreach (var provider in new IInboundEmail?[] { null, new Email(), new Reply(false), new Reply(true) })
    {
      if (provider != null) api.SetProvider(provider);
      trace.Add(JsonSerializer.SerializeToNode(new object[] { api.HasProvider(), await Read(async () => await api.ParseWebhookPayload(headers, email)), await Read(async () => await api.VerifySignature(headers, "first")), await Read(async () => await api.VerifySignature(headers, "other")), await Read(() => Task.FromResult<object>(api.SupportsReply())), await Read(async () => await api.ReplyTo(email, reply)) }));
    }
    Assert.True(JsonNode.DeepEquals(data["trace"], trace), $"expected {data["trace"]}, got {trace}");
  }
}
