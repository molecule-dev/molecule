using Microsoft.AspNetCore.Http;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class TenancyTests
{
  [Fact]
  public async Task PublishedAuthorizationAndScopes()
  {
    var expected = JsonNode.Parse(await Published.Run("tenancy.mjs"))!;
    var p = new SchemaTenancy();
    Assert.Equal(expected["outside"]!.ToString(), Assert.Throws<InvalidOperationException>(() => p.SetTenant("outside")).Message);
    Assert.Equal(expected["deleted"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => p.DeleteTenant("absent"))).Message);
    var trace = await Task.WhenAll(Enumerable.Range(0, 64).Select(i => SchemaTenancy.RunWithTenant("request" + i, async () =>
    {
      var first = p.GetTenant();
      await Task.Yield();
      p.SetTenant("changed" + i);
      var nested = await SchemaTenancy.RunWithTenant("nested", async () => { await Task.Yield(); return p.GetTenant(); });
      return new[] { first, nested, p.GetTenant() };
    })));
    Assert.True(JsonNode.DeepEquals(expected["trace"], JsonSerializer.SerializeToNode(trace)));
    Assert.Null(p.GetTenant());
    Assert.Equal(144, expected["cases"]!.AsArray().Count);
    foreach (var item in expected["cases"]!.AsArray())
    {
      var c = item!;
      string id = "", header = c["tenantHeader"]!.ToString(), mode = c["mode"]!.ToString();
      async Task<string[]?> Resolve(HttpContext ctx)
      {
        await Task.Yield();
        return mode switch { "one" => [id], "many" => [id, "missing"], "error" => throw new InvalidOperationException("lookup failed"), _ => null };
      }
      var api = new SchemaTenancy(new(header, c["defaultTenantId"]?.ToString(), mode is "secure" or "allow" ? null : Resolve, mode == "allow"));
      var tenant = await api.CreateTenant(JsonSerializer.SerializeToElement(new { name = "one", metadata = new { tier = 2 } }));
      id = tenant.GetProperty("id").GetString()!;
      Assert.Matches("^[a-z0-9]+-[a-z0-9]{8}$", id);
      Assert.Equal("active", tenant.GetProperty("status").GetString());
      Assert.Equal(2, tenant.GetProperty("metadata").GetProperty("tier").GetInt32());
      Assert.Equal(tenant.GetProperty("createdAt").GetDateTime(), tenant.GetProperty("updatedAt").GetDateTime());
      Assert.Equal(id, Assert.Single(await api.ListTenants()).GetProperty("id").GetString());
      var ctx = new DefaultHttpContext();
      using var body = new MemoryStream();
      ctx.Response.Body = body;
      if (c["value"] is { } value)
      {
        string[] values = value is JsonArray ? value.Deserialize<string[]>()! : [value.ToString()];
        ctx.Request.Headers[header] = values.Select(v => v.Replace("@id", id)).ToArray();
      }
      var result = new JsonObject();
      try
      {
        await api.GetTenantMiddleware()(ctx, async _ => { await Task.Yield(); result["tenant"] = api.GetTenant(); });
      }
      catch (InvalidOperationException e) { result["error"] = e.Message; }
      result["status"] = ctx.Response.StatusCode;
      result["outside"] = api.GetTenant();
      if (body.Length > 0) result["body"] = JsonNode.Parse(body.ToArray());
      Assert.True(JsonNode.DeepEquals(c["result"], JsonNode.Parse(result.ToJsonString().Replace(id, "@id"))), $"{c} got {result}");
      await SchemaTenancy.RunWithTenant(id, async () => { await api.DeleteTenant(id); Assert.Null(api.GetTenant()); });
      Assert.Empty(await api.ListTenants());
    }
  }
}
