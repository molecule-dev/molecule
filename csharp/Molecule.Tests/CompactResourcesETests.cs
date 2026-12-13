using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class CompactResourcesETests
{
  static DatabaseApi CreateMemDb() => CompactResourcesCTests.CreateMemDb();

  sealed class SteppingClock(DateTimeOffset start) : TimeProvider
  {
    DateTimeOffset current = start;
    public override DateTimeOffset GetUtcNow()
    {
      current = current.AddSeconds(1);
      return current;
    }
  }

  [Fact]
  public async Task StatusPageResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-e.mjs", "status-page"))!.AsObject();
    var db = CreateMemDb();
    var svc = new StatusPageResourceService(db);

    var denied = await svc.CreateServiceAsync(false, new JsonObject { ["name"] = "API", ["url"] = "https://api.example.com" });
    var badUrl = await svc.CreateServiceAsync(true, new JsonObject { ["name"] = "API", ["url"] = "ftp://api.example.com" });
    var credUrl = await svc.CreateServiceAsync(true, new JsonObject { ["name"] = "API", ["url"] = "https://user:pass@api.example.com" });
    var s1 = await svc.CreateServiceAsync(true, new JsonObject { ["name"] = "API", ["url"] = "https://api.example.com" });
    var s2 = await svc.CreateServiceAsync(true, new JsonObject { ["name"] = "Web", ["url"] = "https://web.example.com" });
    var s1Id = s1.Body!["props"]!["id"]!.ToString();
    var s2Id = s2.Body!["props"]!["id"]!.ToString();
    var st0 = await svc.GetStatusAsync();
    await db.Create("checks", new JsonObject { ["serviceId"] = s1Id, ["status"] = "up", ["latencyMs"] = 42, ["checkedAt"] = "2026-01-01T00:00:00.000Z" });
    await db.Create("checks", new JsonObject { ["serviceId"] = s2Id, ["status"] = "degraded", ["latencyMs"] = 500, ["checkedAt"] = "2026-01-01T00:00:01.000Z" });
    var stDeg = await svc.GetStatusAsync();
    await db.Create("checks", new JsonObject { ["serviceId"] = s2Id, ["status"] = "down", ["latencyMs"] = 0, ["checkedAt"] = "2026-01-01T00:00:02.000Z" });
    var stDown = await svc.GetStatusAsync();

    var incMiss = await svc.CreateIncidentAsync(true, new JsonObject
    {
      ["serviceId"] = "11111111-1111-4111-8111-111111111111",
      ["title"] = "Outage",
      ["severity"] = "major",
      ["status"] = "investigating",
      ["startedAt"] = "2026-01-01T00:00:00.000Z",
    });
    var incOk = await svc.CreateIncidentAsync(true, new JsonObject
    {
      ["serviceId"] = s1Id,
      ["title"] = "Outage",
      ["severity"] = "major",
      ["status"] = "investigating",
      ["startedAt"] = "2026-01-01T00:00:00.000Z",
    });
    var incUpd = await svc.UpdateIncidentAsync(true, incOk.Body!["props"]!["id"]!.ToString(), new JsonObject { ["status"] = "resolved" });
    await db.Create("uptimeWindows", new JsonObject { ["serviceId"] = s1Id, ["window"] = "24h", ["uptimePct"] = 99.9, ["totalChecks"] = 100, ["upChecks"] = 99, ["avgLatencyMs"] = 45 });
    var up = await svc.GetUptimeAsync(s1Id);

    var actual = new JsonObject
    {
      ["statuses"] = new JsonArray(denied.Status, badUrl.Status, credUrl.Status, s1.Status, incMiss.Status, incOk.Status, incUpd.Status),
      ["overalls"] = new JsonArray(st0.Body!["status"]!.ToString(), stDeg.Body!["status"]!.ToString(), stDown.Body!["status"]!.ToString()),
      ["incStatus"] = incUpd.Body!["props"]!["status"]!.ToString(),
      ["uptimeCount"] = up.Body!.AsArray().Count,
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task ThreadResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-e.mjs", "thread"))!.AsObject();
    var db = CreateMemDb();
    var svc = new ThreadResourceService(db, new SteppingClock(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero)));

    var t1 = await svc.CreateThreadAsync("u1", "Support #1", "ticket", "tk1");
    var m1 = await svc.AddMessageAsync(t1["id"]!.ToString(), "u1", "First");
    var m2 = await svc.AddMessageAsync(t1["id"]!.ToString(), "u1", "Second");
    var otherMsg = await svc.AddMessageAsync(t1["id"]!.ToString(), "u2", "Forbidden");
    var unread0 = await svc.GetUnreadCountAsync("u1");
    var markWrong = await svc.MarkReadAsync(t1["id"]!.ToString(), "u2", m1!["id"]!.ToString());
    var mark1 = await svc.MarkReadAsync(t1["id"]!.ToString(), "u1", m1["id"]!.ToString());
    var unread1 = await svc.GetUnreadCountAsync("u1");
    await svc.MarkReadAsync(t1["id"]!.ToString(), "u1", m2!["id"]!.ToString());
    var unread2 = await svc.GetUnreadCountAsync("u1");
    var updMsg = await svc.UpdateMessageAsync(m1["id"]!.ToString(), "u1", "First edited");
    await svc.UpdateThreadAsync(t1["id"]!.ToString(), "u1", closed: true);
    var closedMsg = await svc.AddMessageAsync(t1["id"]!.ToString(), "u1", "Blocked");

    var actual = new JsonObject
    {
      ["otherMsg"] = otherMsg,
      ["unread"] = new JsonArray(unread0, unread1, unread2),
      ["markWrong"] = markWrong,
      ["mark1"] = mark1,
      ["editedBody"] = updMsg!["body"]!.ToString(),
      ["hasEditedAt"] = updMsg["editedAt"] is not null,
      ["closedMsg"] = closedMsg,
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task VersionHistoryResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-e.mjs", "version-history"))!.AsObject();
    var db = CreateMemDb();
    var svc = new VersionHistoryResourceService(db);

    var v1 = await svc.CreateVersionAsync("doc", "d1", new JsonObject { ["title"] = "A", ["tags"] = new JsonArray("x"), ["count"] = 1 }, "u1");
    var v2 = await svc.CreateVersionAsync("doc", "d1", new JsonObject { ["title"] = "B", ["tags"] = new JsonArray("x", "y"), ["extra"] = true }, "u2", "edit");
    var diffRev = await svc.DiffVersionsAsync(v2["id"]!.ToString(), v1["id"]!.ToString());
    var restored = await svc.RestoreVersionAsync(v1["id"]!.ToString(), "u1");
    var cnt = await svc.GetVersionCountAsync("doc", "d1");
    var primDiff = VersionHistoryResourceService.DiffSnapshots(JsonValue.Create("old"), JsonValue.Create("new"));

    var actual = new JsonObject
    {
      ["versions"] = new JsonArray(ResourceJsonHelper.ReadInt(v1["version"]), ResourceJsonHelper.ReadInt(v2["version"]), ResourceJsonHelper.ReadInt(restored!["version"])),
      ["v1Changes"] = v1["changes"]?.DeepClone(),
      ["v2Changes"] = v2["changes"]?.DeepClone(),
      ["diffFromVer"] = ResourceJsonHelper.ReadInt(diffRev!["from"]!["version"]),
      ["diffToVer"] = ResourceJsonHelper.ReadInt(diffRev["to"]!["version"]),
      ["diffChanges"] = diffRev["changes"]?.DeepClone(),
      ["restoredReason"] = restored["reason"]!.ToString(),
      ["restoredSnapshot"] = restored["snapshot"]?.DeepClone(),
      ["cnt"] = cnt,
      ["primDiff"] = primDiff,
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task WorkspaceResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-e.mjs", "workspace"))!.AsObject();
    var db = CreateMemDb();
    var svc = new WorkspaceResourceService(db);

    await db.Create("users", new JsonObject { ["id"] = "u2", ["email"] = "bob@example.com" });
    await db.Create("users", new JsonObject { ["id"] = "u3", ["email"] = "eve@example.com" });
    var ws1 = await svc.CreateWorkspaceAsync("u1", "Acme Corp");
    var ws2 = await svc.CreateWorkspaceAsync("u1", "Acme Corp");

    var slugTaken = "";
    try { await svc.CreateWorkspaceAsync("u1", "Dup", ws1["slug"]!.ToString()); }
    catch (WorkspaceError e) { slugTaken = e.Code; }

    var lastOwner = "";
    try { await svc.UpdateMemberRoleAsync(ws1["id"]!.ToString(), "u1", "admin", "owner"); }
    catch (WorkspaceError e) { lastOwner = e.Code; }

    var higherRole = "";
    try { await svc.InviteMemberAsync(ws1["id"]!.ToString(), "bob@example.com", "admin", "owner"); }
    catch (WorkspaceError e) { higherRole = e.Code; }

    var inv = await svc.InviteMemberAsync(ws1["id"]!.ToString(), "bob@example.com", "owner", "admin");
    var invDup = await svc.InviteMemberAsync(ws1["id"]!.ToString(), "bob@example.com", "owner", "admin");

    var wrongEmail = "";
    try { await svc.AcceptInviteAsync(inv["token"]!.ToString(), "u3"); }
    catch (WorkspaceError e) { wrongEmail = e.Code; }

    var mem = await svc.AcceptInviteAsync(inv["token"]!.ToString(), "u2");

    var reuseInvite = "";
    try { await svc.AcceptInviteAsync(inv["token"]!.ToString(), "u2"); }
    catch (WorkspaceError e) { reuseInvite = e.Code; }

    var listU2 = await svc.ListWorkspacesForUserAsync("u2");
    await svc.DeleteWorkspaceAsync(ws2["id"]!.ToString());
    var ws2After = await svc.GetWorkspaceAsync(ws2["id"]!.ToString());

    var actual = new JsonObject
    {
      ["slugs"] = new JsonArray(ws1["slug"]!.ToString(), ws2["slug"]!.ToString()),
      ["slugTaken"] = slugTaken,
      ["lastOwner"] = lastOwner,
      ["higherRole"] = higherRole,
      ["invSameId"] = inv["id"]!.ToString() == invDup["id"]!.ToString(),
      ["wrongEmail"] = wrongEmail,
      ["memRole"] = mem["role"]!.ToString(),
      ["reuseInvite"] = reuseInvite,
      ["u2Total"] = listU2["total"]!.DeepClone(),
      ["ws2After"] = ws2After,
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }
}
