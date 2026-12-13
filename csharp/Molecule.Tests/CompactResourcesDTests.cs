using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class CompactResourcesDTests
{
  static DatabaseApi CreateMemDb() => CompactResourcesCTests.CreateMemDb();

  [Fact]
  public async Task ShareResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-d.mjs", "share"))!.AsObject();
    var db = CreateMemDb();
    var svc = new ShareResourceService(db);

    var s1 = await svc.GrantShareAsync("doc", "d1", "user", "u1", "viewer");
    var s1Upd = await svc.GrantShareAsync("doc", "d1", "user", "u1", "commenter");
    await svc.GrantShareAsync("doc", "d1", "team", "t1", "editor");
    await svc.GrantShareAsync("doc", "d1", "public", "*", "viewer");
    await svc.GrantShareAsync("doc", "d1", "user", "uExp", "owner", expiresAt: "2020-01-01T00:00:00.000Z");
    var effU1 = await svc.GetEffectiveRoleAsync("doc", "d1", "u1", ["t1"]);
    var effAnon = await svc.GetEffectiveRoleAsync("doc", "d1", null, []);
    var effExp = await svc.GetEffectiveRoleAsync("doc", "d1", "uExp", []);
    var canEditU1 = await svc.CanAccessAsync("doc", "d1", "editor", "u1", ["t1"]);
    var canOwnU1 = await svc.CanAccessAsync("doc", "d1", "owner", "u1", ["t1"]);
    var link = await svc.CreateShareLinkAsync("doc", "d1", "commenter");
    var resolved1 = await svc.ResolveShareLinkAsync(link["slug"]!.ToString());
    await svc.RevokeShareLinkAsync(link["id"]!.ToString());
    var resolved2 = await svc.ResolveShareLinkAsync(link["slug"]!.ToString());

    var actual = new JsonObject
    {
      ["sameUpsertId"] = s1["id"]!.ToString() == s1Upd["id"]!.ToString(),
      ["updatedRole"] = s1Upd["role"]!.ToString(),
      ["effU1"] = effU1,
      ["effAnon"] = effAnon,
      ["effExp"] = effExp,
      ["canEditU1"] = canEditU1,
      ["canOwnU1"] = canOwnU1,
      ["slugLen"] = link["slug"]!.ToString().Length,
      ["resolvedBeforeRole"] = resolved1!["role"]!.ToString(),
      ["resolvedAfter"] = resolved2,
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task SubscriberResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-d.mjs", "subscriber"))!.AsObject();
    var db = CreateMemDb();
    var svc = new SubscriberResourceService(db);

    var badChan = await svc.SubscribeAsync(new JsonObject { ["channel"] = "pigeon", ["address"] = "a@b.com" });
    var badAddr = await svc.SubscribeAsync(new JsonObject { ["channel"] = "email", ["address"] = "not-an-email" });
    var sub1 = await svc.SubscribeAsync(new JsonObject { ["channel"] = "email", ["address"] = "alice@example.com", ["topic"] = "news", ["metadata"] = new JsonObject { ["src"] = "web" } });
    var dup = await svc.SubscribeAsync(new JsonObject { ["channel"] = "email", ["address"] = "alice@example.com", ["topic"] = "news" });
    var conf1 = await svc.ConfirmAsync(sub1.Body!["confirmToken"]!.ToString());
    var conf2 = await svc.ConfirmAsync(sub1.Body["confirmToken"]!.ToString());
    var unsub = await svc.UnsubscribeAsync(sub1.Body["unsubscribeToken"]!.ToString());
    var confAfter = await svc.ConfirmAsync(sub1.Body["confirmToken"]!.ToString());

    var pubSub = sub1.Body["subscriber"]!.AsObject();
    var actual = new JsonObject
    {
      ["statuses"] = new JsonArray(badChan.Status, badAddr.Status, sub1.Status, dup.Status, conf1.Status, conf2.Status, unsub.Status, confAfter.Status),
      ["keys"] = new JsonArray(badChan.ErrorKey, badAddr.ErrorKey, dup.ErrorKey, confAfter.ErrorKey),
      ["publicHasTokens"] = pubSub.ContainsKey("confirmToken") || pubSub.ContainsKey("unsubscribeToken"),
      ["confirmedStatus"] = conf1.Body!["status"]!.ToString(),
      ["unsubStatus"] = unsub.Body!["status"]!.ToString(),
      ["validSms"] = SubscriberResourceService.IsValidAddress("sms", "+15551234567"),
      ["validWebhook"] = SubscriberResourceService.IsValidAddress("webhook", "https://hooks.example.com/a"),
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task TemplateResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-d.mjs", "template"))!.AsObject();
    var db = CreateMemDb();
    var svc = new TemplateResourceService(db);

    var t1 = await svc.CreateTemplateAsync(new JsonObject
    {
      ["resourceType"] = "doc",
      ["slug"] = "welcome-email",
      ["name"] = "Welcome",
      ["snapshot"] = new JsonObject
      {
        ["subject"] = "Hello {{name}}",
        ["lines"] = new JsonArray("Welcome to {{org}}", "Role: {{role}}"),
        ["count"] = 3,
      },
      ["variables"] = new JsonArray
      {
        new JsonObject { ["name"] = "org", ["defaultValue"] = "Acme" },
        new JsonObject { ["name"] = "name", ["required"] = true },
        new JsonObject { ["name"] = "secret", ["required"] = true },
      },
      ["tags"] = new JsonArray("onboarding"),
      ["isPublic"] = true,
      ["createdBy"] = "u1",
    });
    var t2 = await svc.CreateTemplateAsync(new JsonObject
    {
      ["resourceType"] = "doc",
      ["slug"] = "private-note",
      ["name"] = "Private",
      ["snapshot"] = new JsonObject { ["body"] = "{{note}}" },
      ["tags"] = new JsonArray("internal"),
      ["isPublic"] = false,
      ["createdBy"] = "u1",
    });
    var conflictCode = "";
    try
    {
      await svc.CreateTemplateAsync(new JsonObject { ["resourceType"] = "doc", ["slug"] = "welcome-email", ["name"] = "Dup", ["snapshot"] = new JsonObject() });
    }
    catch (TemplateConflictException ex)
    {
      conflictCode = ex.Code;
    }

    var inst = await svc.InstantiateByIdAsync(t1["id"]!.ToString(), new JsonObject { ["name"] = "Alice", ["role"] = null });
    var upd = await svc.UpdateTemplateAsync(t1["id"]!.ToString(), new JsonObject { ["name"] = "Welcome v2" });
    var listU1 = await svc.ListTemplatesAsync(viewerId: "u1");
    var listU2 = await svc.ListTemplatesAsync(viewerId: "u2", createdBy: "u1");
    var listTag = await svc.ListTemplatesAsync(viewerId: "u1", tags: ["internal"]);
    var delOk = await svc.DeleteTemplateAsync(t2["id"]!.ToString());

    var actual = new JsonObject
    {
      ["conflictCode"] = conflictCode,
      ["inst"] = inst,
      ["versionAfterUpd"] = ResourceJsonHelper.ReadInt(upd!["version"]),
      ["totals"] = new JsonArray(listU1["total"]!.DeepClone(), listU2["total"]!.DeepClone(), listTag["total"]!.DeepClone()),
      ["delOk"] = delOk,
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }
}
