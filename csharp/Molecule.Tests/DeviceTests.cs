using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public class DeviceTests
{
  private sealed class StubPush(Func<Task<string?>> fetch) : IWebPush
  {
    public void Configure(JsonElement? config = null) { }
    public Task<JsonElement> Send(JsonElement subscription, JsonElement payload, JsonElement? options = null) => Task.FromResult(JsonSerializer.SerializeToElement(new { statusCode = 201 }));
    public Task<PushResult[]> SendMany(JsonElement[] subscriptions, JsonElement payload, JsonElement? options = null) => Task.FromResult(Array.Empty<PushResult>());
    public JsonElement GenerateVapidKeys() => JsonSerializer.SerializeToElement(new { publicKey = "p", privateKey = "s" });
    public string? GetPublicKey() => null;
    public Task<string?> FetchPublicKey() => fetch();
  }

  private sealed class SpyAnalytics : IAnalytics
  {
    public List<AnalyticsEvent> Events { get; } = [];
    public Task Track(AnalyticsEvent item) { lock (Events) Events.Add(item); return Task.CompletedTask; }
    public Task Identify(AnalyticsUser user) => Task.CompletedTask;
    public Task Page(AnalyticsPage page) => Task.CompletedTask;
    public Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default)
    {
      lock (Events) Events.Add(new(name, properties, UserId: userId));
      return Task.CompletedTask;
    }
  }

  private static void CheckRoutes(IServiceProvider services)
  {
    static string Canonical(string path) => Regex.Replace(path, @"\{[^}]+\}|:[a-zA-Z0-9_]+", "{}");
    var file = Path.Combine(AppContext.BaseDirectory, "../../../../../go/app/testdata/typescript-routes.txt");
    var expected = File.ReadLines(file).Select(line => line.Split('\t'))
      .Where(row => row[0] == "@molecule/api-resource-device")
      .Select(row => row[1] + " " + Canonical("/api" + row[2])).Order(StringComparer.Ordinal).ToArray();
    var actual = services.GetRequiredService<EndpointDataSource>().Endpoints.OfType<RouteEndpoint>()
      .Where(e => e.RoutePattern.RawText is string p && p.StartsWith("/api/devices", StringComparison.Ordinal))
      .SelectMany(e => e.Metadata.GetRequiredMetadata<IHttpMethodMetadata>().HttpMethods.Select(m => m + " " + Canonical(e.RoutePattern.RawText!)))
      .Order(StringComparer.Ordinal).ToArray();
    Assert.Equal(5, expected.Length);
    Assert.Equal(expected, actual);
  }

  [Fact]
  public async Task PublishedDeviceLifecycle() => await RecoveryTests.WithAccountStores(Compare);
  static async Task Compare(string provider, string connection)
  {
    await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Development").UseSetting("DatabaseProvider", provider)
      .UseSetting("ConnectionStrings:Database", connection).UseSetting("injected:0", "@molecule/api-resource-device"));
    CheckRoutes(application.Services);
    var bonds = application.Services.GetRequiredService<Bonds>();
    var analytics = new SpyAnalytics();
    bonds.Bond("analytics", analytics);
    var deviceService = bonds.Require<IDeviceService>("device");
    using var client = application.CreateClient();
    using var other = application.CreateClient();
    using var outsider = application.CreateClient();
    using var anonymous = application.CreateClient();
    const string path = "/api/devices";
    var email = Guid.NewGuid() + "@example.org";
    var password = Guid.NewGuid().ToString();
    var signup = await client.PostAsJsonAsync("/api/users", new { email, password, deviceName = "phone" });
    signup.EnsureSuccessStatusCode();
    var userId = (await signup.Content.ReadFromJsonAsync<JsonNode>())!["user"]!["id"]!.ToString();
    var login = await other.PostAsJsonAsync("/api/users/log-in", new { email, password, deviceName = "desktop" });
    login.EnsureSuccessStatusCode();
    Assert.Equal(2, analytics.Events.Count(e => e.Name == "device.registered"));
    using (var unauth = await anonymous.GetAsync(path))
    {
      Assert.Equal(HttpStatusCode.Unauthorized, unauth.StatusCode);
      Assert.Equal("no-store", unauth.Headers.CacheControl?.ToString());
      var err = (await unauth.Content.ReadFromJsonAsync<JsonNode>())!;
      Assert.Equal("resource.error.unauthorized", err["errorKey"]!.ToString());
      Assert.Equal("Unauthorized.", err["error"]!.ToString());
    }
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
      Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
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
    // Unauthenticated GET /api/devices/push/public-key using real bonded IWebPush (including FetchPublicKey throw -> 503).
    for (int i = 0; i < 4; i++)
    {
      if (i == 1) bonds.Bond("push-notifications", new StubPush(() => Task.FromResult<string?>(null)));
      if (i == 2) bonds.Bond("push-notifications", new StubPush(() => Task.FromException<string?>(new InvalidOperationException("upstream down"))));
      if (i == 3) bonds.Bond("push-notifications", new StubPush(() => Task.FromResult<string?>("example-key")));
      await Check(await anonymous.GetAsync(path + "/push/public-key"), data["push"]![i]!);
    }
    foreach (var row in data["rows"]!.AsArray())
    {
      var args = row!["query"]!.AsObject().Select(k => k.Value is JsonObject sub ? k.Key + "[" + sub.First().Key + "]=" + sub.First().Value : k.Key + "=" + k.Value);
      await Check(await client.GetAsync(path + "?" + string.Join("&", args)), row);
    }
    var address = path + "/" + deviceId;
    await Check(await client.GetAsync(address), data["read"]!);
    // Foreign GET/PATCH/DELETE (including foreign invalid/malformed PATCH) must return 401 JSON matching TS authUser.
    foreach (var req in new[]
    {
      outsider.GetAsync(address),
      outsider.PatchAsJsonAsync(address, new { name = "else" }),
      outsider.PatchAsync(address, new StringContent("{bad json", Encoding.UTF8, "application/json")),
      outsider.DeleteAsync(address)
    })
    {
      using var forbidden = await req;
      Assert.Equal(HttpStatusCode.Unauthorized, forbidden.StatusCode);
      Assert.Equal("no-store", forbidden.Headers.CacheControl?.ToString());
      var body = (await forbidden.Content.ReadFromJsonAsync<JsonNode>())!;
      Assert.Equal("resource.error.unauthorized", body["errorKey"]!.ToString());
      Assert.Equal(data["authErr"]!.ToString(), body["error"]!.ToString());
    }
    analytics.Events.Clear();
    foreach (var row in data["updates"]!.AsArray()) await Check(await client.PatchAsJsonAsync(address, row!["input"]), row);
    // Verify device.push_subscribed analytics properties match published TS (no null hasPushSubscription leak).
    var subscribed = analytics.Events.Where(e => e.Name == "device.push_subscribed").ToArray();
    var expectedSubscribed = data["analyticsNames"]!.AsArray().Where(x => x![0]!.ToString() == "device.push_subscribed").ToArray();
    Assert.Equal(expectedSubscribed.Length, subscribed.Length);
    for (int i = 0; i < subscribed.Length; i++)
      Assert.True(JsonNode.DeepEquals(expectedSubscribed[i]![1], JsonSerializer.SerializeToNode(subscribed[i].Properties, JsonSerializerOptions.Web)));

    // Verify GetWithPushSubscription returns subscribed device (and only subscribed devices).
    var patchSub = await client.PatchAsJsonAsync(address, new { pushPlatform = "web", pushSubscription = new { endpoint = "https://push.test/1", keys = new { auth = "a", p256dh = "p" } }, hasPushSubscription = true });
    patchSub.EnsureSuccessStatusCode();
    var pushTargets = await deviceService.GetWithPushSubscription(Guid.Parse(userId));
    var target = Assert.Single(pushTargets);
    Assert.Equal(Guid.Parse(deviceId), target.Id);
    Assert.Equal("web", target.PushPlatform);
    Assert.Equal("https://push.test/1", target.PushSubscription!["endpoint"]!.ToString());

    // UpdateLastSeen advances UpdatedAt.
    var beforeSeen = DateTimeOffset.Parse((await client.GetFromJsonAsync<JsonNode>(address))!["props"]!["updatedAt"]!.ToString());
    await Task.Delay(15);
    await deviceService.UpdateLastSeen(Guid.Parse(deviceId));
    var afterSeen = DateTimeOffset.Parse((await client.GetFromJsonAsync<JsonNode>(address))!["props"]!["updatedAt"]!.ToString());
    Assert.True(afterSeen > beforeSeen);

    // OnRevoked subscription + unsubscribe + repeated DELETE 401.
    List<Guid?> revocations = [];
    var unsubscribe = deviceService.OnRevoked(id => revocations.Add(id));
    Assert.True(await deviceService.Exists(Guid.Parse(deviceId)));
    await Check(await other.DeleteAsync(address), data["removed"]!);
    Assert.False(await deviceService.Exists(Guid.Parse(deviceId)));
    Assert.Equal([Guid.Parse(deviceId)], revocations);
    Assert.Contains(analytics.Events, e => e.Name == "device.deleted" && e.Properties?["deviceId"]?.ToString() == deviceId);
    using (var repeated = await other.DeleteAsync(address))
    {
      Assert.Equal(HttpStatusCode.Unauthorized, repeated.StatusCode);
      Assert.Equal("resource.error.unauthorized", (await repeated.Content.ReadFromJsonAsync<JsonNode>())!["errorKey"]!.ToString());
    }
    Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/users/me")).StatusCode);
    Assert.Single((await other.GetFromJsonAsync<JsonArray>(path))!);

    // Named-device reuse must NOT emit device.registered.
    analytics.Events.Clear();
    (await client.PostAsJsonAsync("/api/users/log-in", new { email, password, deviceName = "desktop" })).EnsureSuccessStatusCode();
    Assert.DoesNotContain(analytics.Events, e => e.Name == "device.registered");
    var reused = Assert.Single((await client.GetFromJsonAsync<JsonArray>(path))!);
    Assert.Equal(devices[1]!["id"]!.ToString(), reused!["id"]!.ToString());
    Assert.Equal(HttpStatusCode.Unauthorized, (await other.GetAsync(path)).StatusCode);

    // Concurrent CreateOrUpdate race safety: 6 concurrent calls produce ONE device and ONE device.registered event.
    analytics.Events.Clear();
    var userGuid = Guid.Parse(userId);
    var concurrentIds = await Task.WhenAll(Enumerable.Range(0, 6).Select(_ => deviceService.CreateOrUpdate(userGuid, "concurrent-tablet")));
    var singleConcurrentId = Assert.Single(concurrentIds.Distinct());
    Assert.NotNull(singleConcurrentId);
    Assert.Single(analytics.Events, e => e.Name == "device.registered");
    await deviceService.Delete(singleConcurrentId!.Value);
    Assert.Equal([Guid.Parse(deviceId), singleConcurrentId], revocations);
    unsubscribe();
    var extraId = await deviceService.CreateOrUpdate(userGuid, "after-unsub");
    Assert.NotNull(extraId);
    await deviceService.Delete(extraId!.Value);
    Assert.Equal(2, revocations.Count);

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
