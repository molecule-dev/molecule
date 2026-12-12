using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class DeviceTests
{
  [Fact]
  public async Task PublishedDeviceLifecycle() => await RecoveryTests.WithAccountStores(Compare);
  static async Task Compare(string provider, string connection)
  {
    await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Development").UseSetting("DatabaseProvider", provider)
      .UseSetting("ConnectionStrings:Database", connection).UseSetting("injected:0", "@molecule/api-resource-device"));
    using var client = application.CreateClient();
    using var other = application.CreateClient();
    using var outsider = application.CreateClient();
    const string path = "/api/devices";
    var email = Guid.NewGuid() + "@example.org";
    var password = Guid.NewGuid().ToString();
    var signup = await client.PostAsJsonAsync("/api/users", new { email, password, deviceName = "phone" });
    signup.EnsureSuccessStatusCode();
    var userId = (await signup.Content.ReadFromJsonAsync<JsonNode>())!["user"]!["id"]!.ToString();
    var login = await other.PostAsJsonAsync("/api/users/log-in", new { email, password, deviceName = "desktop" });
    login.EnsureSuccessStatusCode();
    Assert.Equal(HttpStatusCode.Unauthorized, (await outsider.GetAsync(path)).StatusCode);
    (await outsider.PostAsJsonAsync("/api/users", new { email = Guid.NewGuid() + "@example.org", password })).EnsureSuccessStatusCode();
    var devices = (await client.GetFromJsonAsync<JsonArray>(path))!;
    Assert.Equal(2, devices.Count);
    var deviceId = devices[0]!["id"]!.ToString();
    Assert.True(devices[0]!["isCurrent"]!.GetValue<bool>());
    Assert.Equal("phone", devices[0]!["name"]!.ToString());
    Assert.Equal("desktop", devices[1]!["name"]!.ToString());
    foreach (var device in devices)
    {
      device!.AsObject().Remove("isCurrent");
      Assert.Equal(userId, device["userId"]!.ToString());
      Assert.Equal(new[] { "createdAt", "id", "name", "updatedAt", "userId" }, device.AsObject().Select(k => k.Key).Order(StringComparer.Ordinal));
    }
    var data = JsonNode.Parse(await Published.Run("devices.mjs", JsonSerializer.Serialize(new { devices, session = new { userId, deviceId } })))!;
    static async Task Check(HttpResponseMessage response, JsonNode row)
    {
      Assert.Equal(row["statusCode"]!.GetValue<int>(), (int)response.StatusCode);
      var actual = await response.Content.ReadFromJsonAsync<JsonNode>();
      var expected = row["body"]!;
      if (row["input"] != null && expected["props"]?["updatedAt"] is { } stamp)
      {
        var time = actual!["props"]!["updatedAt"]!.ToString();
        Assert.InRange((DateTimeOffset.Parse(time) - DateTimeOffset.Parse(stamp.ToString())).Duration(), TimeSpan.Zero, TimeSpan.FromSeconds(60));
        stamp.ReplaceWith(time);
      }
      Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected} got {actual}");
    }
    var bonds = application.Services.GetRequiredService<Bonds>();
    for (int i = 0; i < 3; i++)
    {
      if (i == 1) bonds.Bond("push-notifications", new PushPublicKey(() => Task.FromResult<string?>(null)));
      if (i == 2) bonds.Bond("push-notifications", new PushPublicKey(() => Task.FromResult<string?>("example-key")));
      await Check(await outsider.GetAsync(path + "/push/public-key"), data["push"]![i]!);
    }
    foreach (var row in data["rows"]!.AsArray())
    {
      var args = row!["query"]!.AsObject().Select(k => k.Value is JsonObject sub ? k.Key + "[" + sub.First().Key + "]=" + sub.First().Value : k.Key + "=" + k.Value);
      await Check(await client.GetAsync(path + "?" + string.Join("&", args)), row);
    }
    var address = path + "/" + deviceId;
    await Check(await client.GetAsync(address), data["read"]!);
    Assert.Equal(HttpStatusCode.Forbidden, (await outsider.GetAsync(address)).StatusCode);
    Assert.Equal(HttpStatusCode.Forbidden, (await outsider.PatchAsJsonAsync(address, new { name = "else" })).StatusCode);
    Assert.Equal(HttpStatusCode.Forbidden, (await outsider.DeleteAsync(address)).StatusCode);
    foreach (var row in data["updates"]!.AsArray()) await Check(await client.PatchAsJsonAsync(address, row!["input"]), row);
    await Check(await other.DeleteAsync(address), data["removed"]!);
    Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/users/me")).StatusCode);
    Assert.Single((await other.GetFromJsonAsync<JsonArray>(path))!);
    (await client.PostAsJsonAsync("/api/users/log-in", new { email, password, deviceName = "desktop" })).EnsureSuccessStatusCode();
    var reused = Assert.Single((await client.GetFromJsonAsync<JsonArray>(path))!);
    Assert.Equal(devices[1]!["id"]!.ToString(), reused!["id"]!.ToString());
    Assert.Equal(HttpStatusCode.Unauthorized, (await other.GetAsync(path)).StatusCode);
    using var firstUnnamed = application.CreateClient();
    using var secondUnnamed = application.CreateClient();
    foreach (var browser in new[] { firstUnnamed, secondUnnamed })
      (await browser.PostAsJsonAsync("/api/users/log-in", new { email, password })).EnsureSuccessStatusCode();
    var firstList = (await firstUnnamed.GetFromJsonAsync<JsonArray>(path))!;
    var secondList = (await secondUnnamed.GetFromJsonAsync<JsonArray>(path))!;
    Assert.Equal("Unknown", firstList[0]!["name"]!.ToString());
    Assert.Equal("Unknown", secondList[0]!["name"]!.ToString());
    Assert.NotEqual(firstList[0]!["id"]!.ToString(), secondList[0]!["id"]!.ToString());
    var changed = await firstUnnamed.PatchAsJsonAsync("/api/users/" + userId + "/password", new { currentPassword = password, newPassword = Guid.NewGuid().ToString() });
    changed.EnsureSuccessStatusCode();
    Assert.Equal(HttpStatusCode.Unauthorized, (await secondUnnamed.GetAsync(path)).StatusCode);
    Assert.Single((await firstUnnamed.GetFromJsonAsync<JsonArray>(path))!);
  }
}
