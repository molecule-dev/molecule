using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using Molecule.Core.Delegates;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class NotificationDatabaseTests
{
  [Fact]
  public async Task PublishedStorage() => await RecoveryTests.WithAccountStores(Compare);
  private static async Task Compare(string provider, string connection)
  {
    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["injected:0"] = "@molecule/api-notification-center-database", ["injected:1"] = "@molecule/api-monitoring-default", ["injected:2"] = "@molecule/api-cache-memory", ["ConnectionStrings:Database"] = connection, ["DatabaseProvider"] = provider }).Build();
    await using var services = new ServiceCollection().AddSingleton<TimeProvider>(new TotpTests.Clock()).AddMolecule().AddProviders(config).AddDatabase(config).BuildServiceProvider();
    var monitoring = services.GetRequiredService<Monitoring>();
    monitoring.GetProvider().Register(monitoring.CreateDatabaseCheck());
    monitoring.GetProvider().Register(monitoring.CreateCacheCheck());
    Assert.Equal("operational", (await monitoring.RunAll()).Status);
    var api = services.GetRequiredService<NotificationCenterApi>();
    var bulk = Enumerable.Range(0, 63).Select(i => JsonSerializer.SerializeToElement(new { userId = i < 55 ? "a" : "b", notification = new { type = i % 2 == 0 ? "like" : "comment", title = $"message {i}", body = "test", data = i % 3 == 0 ? new { index = i } : null, channels = new[] { "in_app" } } })).ToArray();
    JsonElement[] queries = [.. new object[] { new { }, new { read = false }, new { read = true }, new { type = "like", limit = 4, offset = 2 }, new { limit = 0 }, new { type = "comment", read = false }, new { type = "missing" } }.Select(q => JsonSerializer.SerializeToElement(q))];
    JsonElement[] patches = [.. new object[] { new { }, new { push = false }, new { email = false, sms = true }, new { channels = new { mail = true } }, new { channels = new { app = false } }, new { } }.Select(o => JsonSerializer.SerializeToElement(o))];
    var first = await api.Send("a", bulk[0].GetProperty("notification"));
    var rest = await api.SendBulk(bulk[1..]);
    var ids = rest.Prepend(first).Select(n => n.GetProperty("id").GetString()!).ToArray();
    Assert.Equal(63, ids.Distinct().Count());
    Assert.All(ids, id => Assert.Equal(4, Guid.Parse(id).Version));
    List<object> observed = [first, rest, await api.SendBulk([])];
    foreach (var who in new[] { "b", "a" })
    {
      observed.Add(await api.GetUnreadCount(who));
      observed.Add(await api.MarkRead(who, ids[0]));
      observed.Add(await api.GetUnreadCount(who));
      foreach (var query in queries) observed.Add(await api.GetAll(who, query));
      observed.Add(await api.DeleteNotification(who, ids[0]));
      observed.Add(await api.DeleteNotification(who, ids[0]));
      await api.MarkAllRead(who);
      observed.Add(await api.GetAll(who));
      observed.Add(await api.GetUnreadCount(who));
      observed.Add(await api.GetPreferences(who));
      foreach (var patch in patches) { await api.SetPreferences(who, patch); observed.Add(await api.GetPreferences(who)); }
    }
    var reference = JsonNode.Parse(await Published.Run("notification-db.mjs", JsonSerializer.Serialize(new { ids, bulk, queries, patches })))!.AsArray();
    Assert.Equal(45, reference.Count);
    Assert.Equal(reference.Count, observed.Count);
    for (int i = 0; i < reference.Count; i++) Assert.True(JsonNode.DeepEquals(reference[i], JsonSerializer.SerializeToNode(observed[i])), $"{provider} mismatch at {i}");
    await Assert.ThrowsAsync<KeyNotFoundException>(() => api.SendBulk([bulk[0], JsonSerializer.SerializeToElement(new { })]));
    Assert.Equal(0, await api.GetUnreadCount("a"));
    await Task.WhenAll(api.SetPreferences("c", patches[1]), api.SetPreferences("c", patches[2]));
    var prefs = await api.GetPreferences("c");
    Assert.False(prefs.GetProperty("push").GetBoolean());
    Assert.True(prefs.GetProperty("sms").GetBoolean());
  }
}
