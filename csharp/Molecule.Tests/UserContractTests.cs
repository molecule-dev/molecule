using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public class UserContractTests
{
  private sealed class SpyAnalytics : IAnalyticsEvents
  {
    private readonly List<JsonObject> events = [];
    private readonly List<JsonObject> identifies = [];
    private readonly Lock gate = new();

    public Task Identify(AnalyticsUser user)
    {
      lock (gate)
      {
        identifies.Add(new JsonObject
        {
          ["hasUserId"] = !string.IsNullOrEmpty(user.UserId),
          ["email"] = user.Email,
          ["name"] = user.Name
        });
      }
      return Task.CompletedTask;
    }

    public Task Track(AnalyticsEvent item)
    {
      if (item.Name == "device.registered") return Task.CompletedTask;
      lock (gate)
      {
        events.Add(new JsonObject
        {
          ["name"] = item.Name,
          ["hasUserId"] = !string.IsNullOrEmpty(item.UserId),
          ["properties"] = item.Properties == null ? null : JsonSerializer.SerializeToNode(item.Properties, JsonSerializerOptions.Web)
        });
      }
      return Task.CompletedTask;
    }

    public Task Page(AnalyticsPage page) => Task.CompletedTask;

    public JsonObject Drain()
    {
      lock (gate)
      {
        var ev = new JsonArray(events.Select(e => e.DeepClone()).ToArray());
        var id = new JsonArray(identifies.Select(i => i.DeepClone()).ToArray());
        events.Clear();
        identifies.Clear();
        return new JsonObject { ["events"] = ev, ["identifies"] = id };
      }
    }
  }

  private sealed class SpyPush : IWebPush
  {
    private readonly List<JsonObject> sent = [];
    private readonly Lock gate = new();

    public void Configure(JsonElement? config = null) { }

    public Task<JsonElement> Send(JsonElement subscription, JsonElement payload, JsonElement? options = null)
    {
      lock (gate)
      {
        sent.Add(new JsonObject
        {
          ["subscription"] = JsonNode.Parse(subscription.GetRawText()),
          ["payload"] = JsonNode.Parse(payload.GetRawText())
        });
      }
      return Task.FromResult(JsonSerializer.SerializeToElement(new { statusCode = 201 }));
    }

    public async Task<PushResult[]> SendMany(JsonElement[] subscriptions, JsonElement payload, JsonElement? options = null)
    {
      var results = new List<PushResult>();
      foreach (var sub in subscriptions)
        results.Add(new(sub, await Send(sub, payload, options)));
      return [.. results];
    }

    public JsonElement GenerateVapidKeys() => JsonSerializer.SerializeToElement(new { publicKey = "pub", privateKey = "priv" });
    public string? GetPublicKey() => "pub";

    public JsonArray Drain()
    {
      lock (gate)
      {
        var arr = new JsonArray(sent.Select(s => s.DeepClone()).ToArray());
        sent.Clear();
        return arr;
      }
    }
  }

  private sealed class SpyDeviceService(IDeviceService inner) : IDeviceService
  {
    public readonly List<Guid> DeletedUsers = [];
    public readonly List<(Guid UserId, string DeviceName)> CreatedNames = [];

    public async Task<Guid?> CreateOrUpdate(Guid userId, string deviceName)
    {
      CreatedNames.Add((userId, deviceName));
      return await inner.CreateOrUpdate(userId, deviceName);
    }

    public Task UpdateLastSeen(Guid deviceId) => inner.UpdateLastSeen(deviceId);
    public Task<bool> Exists(Guid deviceId) => inner.Exists(deviceId);
    public Task Delete(Guid deviceId) => inner.Delete(deviceId);

    public async Task DeleteByUserId(Guid userId)
    {
      DeletedUsers.Add(userId);
      await inner.DeleteByUserId(userId);
    }

    public Task DeleteOthersByUserId(Guid userId, Guid keepDeviceId) => inner.DeleteOthersByUserId(userId, keepDeviceId);
    public Action OnRevoked(Action<Guid?> listener) => inner.OnRevoked(listener);
    public Task<DevicePushTarget[]> GetWithPushSubscription(Guid userId) => inner.GetWithPushSubscription(userId);
  }

  private sealed class SpyPaymentRecords : IPaymentRecords, IDeletablePaymentRecords
  {
    public readonly List<Guid> DeletedUsers = [];
    public Task<Purchase?> FindByUserId(Guid id, string platform) => Task.FromResult<Purchase?>(null);
    public Task<Purchase?> FindByTransaction(string platform, string transaction) => Task.FromResult<Purchase?>(null);
    public Task<Purchase?> FindByCustomer(string platform, string customer) => Task.FromResult<Purchase?>(null);
    public Task Store(Purchase purchase) => Task.CompletedTask;
    public Task DeleteByUserId(Guid userId)
    {
      DeletedUsers.Add(userId);
      return Task.CompletedTask;
    }
  }

  private sealed class StubOAuthVerifier : IOAuthVerifier
  {
    public JsonObject? Profile;
    public Task<JsonObject?> Verify(string code, string? verifier = null, string? redirectUri = null) => Task.FromResult(Profile);
  }

  private sealed class StubPlanService : IPlanService, IDefaultPlanService
  {
    public PaymentPlan? FindPlan(string key) => key switch
    {
      "" => new PaymentPlan(""),
      "pro" => new PaymentPlan("pro", "stripe", "prod_pro"),
      _ => null
    };
    public PaymentPlan? FindPlanByProductId(string id) => id == "prod_pro" ? new PaymentPlan("pro", "stripe", "prod_pro") : null;
    public PaymentPlan? GetDefaultPlan() => new PaymentPlan("");
  }

  private sealed class StubTwoFactor : Molecule.Core.Delegates.ITwoFactorProvider
  {
    public string ActiveCode = "123456";
    public long ActiveStep = 100;

    public string GenerateSecret() => "SECRET";

    public Task<JsonElement> GetUrls(JsonElement input)
      => Task.FromResult(JsonSerializer.SerializeToElement(new { otpauth = "otpauth://totp/app" }));

    public Task<JsonElement> Verify(JsonElement input)
    {
      var token = input.TryGetProperty("token", out var tok) && tok.ValueKind == JsonValueKind.String ? tok.GetString() : null;
      long? after = input.TryGetProperty("afterTimeStep", out var aft) && aft.ValueKind == JsonValueKind.Number ? aft.GetInt64() : null;
      if (token != ActiveCode || (after.HasValue && ActiveStep <= after.Value))
        return Task.FromResult(JsonSerializer.SerializeToElement(new { valid = false }));
      return Task.FromResult(JsonSerializer.SerializeToElement(new { valid = true, timeStep = ActiveStep }));
    }
  }

  private static StringContent RawJson(string json) => new(json, Encoding.UTF8, "application/json");
  private static string Sha256Hex(string raw) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(raw)));

  [Fact]
  public async Task PublishedUserResourceContracts() => await RecoveryTests.WithAccountStores(Compare);

  private static async Task Compare(string provider, string connection)
  {
    var expected = JsonNode.Parse(await Published.Run("users.mjs"))!;

    await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
      builder.UseEnvironment("Development")
        .UseSetting("DatabaseProvider", provider)
        .UseSetting("ConnectionStrings:Database", connection)
        .UseSetting("OAUTH_REQUIRE_STATE", "false")
        .UseSetting("injected:0", "@molecule/api-two-factor-otplib")
        .UseSetting("injected:1", "@molecule/api-oauth-github")
        .UseSetting("injected:2", "@molecule/api-resource-device"));

    using var client = application.CreateClient();
    using var rawClient = application.CreateClient(new WebApplicationFactoryClientOptions { HandleCookies = false });
    using var oauthClient = application.CreateClient();
    using var bobClient = application.CreateClient();

    var bonds = application.Services.GetRequiredService<Bonds>();
    var spyAnalytics = new SpyAnalytics();
    var spyPush = new SpyPush();
    var spyDevice = new SpyDeviceService(bonds.Require<IDeviceService>("device"));
    var spyPayments = new SpyPaymentRecords();
    var stubOAuth = new StubOAuthVerifier();
    var stubTwoFactor = new StubTwoFactor();

    bonds.Bond("analytics", spyAnalytics);
    bonds.Bond("push-notifications", spyPush);
    bonds.Bond("device", spyDevice);
    bonds.Bond("paymentRecords", spyPayments);
    bonds.Bond("oauth-verify", stubOAuth, "github");
    bonds.Bond("two-factor", stubTwoFactor);

    const string root = "/api/users";

    // 1. Signup validation, nested envelope, non-object & malformed JSON
    string[] signupBadPayloads =
    [
      "null",
      "[]",
      "\"str\"",
      "{}",
      JsonSerializer.Serialize(new { user = new { email = "nest@example.org", password = "password123" } }),
      JsonSerializer.Serialize(new { username = "bad!name", password = "password123" }),
      JsonSerializer.Serialize(new { email = "bad-email", password = "password123" }),
      JsonSerializer.Serialize(new { email = "short@example.org", password = "short" }),
      JsonSerializer.Serialize(new { email = "long@example.org", password = new string('x', 1025) })
    ];
    var actualSignupErrors = new JsonArray();
    foreach (var payload in signupBadPayloads)
    {
      using var res = await rawClient.PostAsync(root, RawJson(payload));
      var json = (await res.Content.ReadFromJsonAsync<JsonObject>())!;
      actualSignupErrors.Add(new JsonObject
      {
        ["statusCode"] = (int)res.StatusCode,
        ["errorKey"] = json["errorKey"]?.DeepClone(),
        ["error"] = json["error"]?.DeepClone()
      });
    }
    Assert.True(JsonNode.DeepEquals(expected["signupErrors"], actualSignupErrors), $"signupErrors mismatch: expected {expected["signupErrors"]}, got {actualSignupErrors}");

    // Malformed JSON -> structured 400 badRequest
    using (var badSignup = await rawClient.PostAsync(root, RawJson("{not-json")))
    {
      Assert.Equal(HttpStatusCode.BadRequest, badSignup.StatusCode);
      Assert.Equal("user.error.badRequest", (await badSignup.Content.ReadFromJsonAsync<JsonNode>())!["errorKey"]!.ToString());
    }

    // Valid signup + duplicates + analytics
    spyAnalytics.Drain();
    using var aliceSignup = await client.PostAsJsonAsync(root, new
    {
      username = "alice",
      email = "Alice@Example.org",
      name = "Alice",
      password = "password123",
      deviceName = "Alice Phone",
      emailVerified = true,
      twoFactorEnabled = true,
      planKey = "pro"
    });
    Assert.True(aliceSignup.Headers.CacheControl?.NoStore);
    var aliceBody = (await aliceSignup.Content.ReadFromJsonAsync<JsonObject>())!;
    var aliceId = Guid.Parse(aliceBody["props"]!["id"]!.ToString());
    var aliceToken = aliceBody["accessToken"]!.ToString();

    using var dupUserRes = await rawClient.PostAsJsonAsync(root, new { username = "alice", email = "other@example.org", password = "password123" });
    var dupUserJson = (await dupUserRes.Content.ReadFromJsonAsync<JsonObject>())!;
    using var dupEmailRes = await rawClient.PostAsJsonAsync(root, new { username = "alice2", email = "alice@example.org", password = "password123" });
    var dupEmailJson = (await dupEmailRes.Content.ReadFromJsonAsync<JsonObject>())!;

    var actualSignup = new JsonObject
    {
      ["statusCode"] = (int)aliceSignup.StatusCode,
      ["hasAccessToken"] = !string.IsNullOrEmpty(aliceToken),
      ["hasUserEqualProps"] = JsonNode.DeepEquals(aliceBody["user"], aliceBody["props"]),
      ["emailNormalized"] = aliceBody["props"]!["email"]!.ToString(),
      ["emailVerifiedPresent"] = aliceBody["props"]!.AsObject().ContainsKey("emailVerified"),
      ["twoFactorPresent"] = aliceBody["props"]!.AsObject().ContainsKey("twoFactorEnabled"),
      ["planKeyPresent"] = aliceBody["props"]!.AsObject().ContainsKey("planKey"),
      ["dupUser"] = new JsonObject
      {
        ["statusCode"] = (int)dupUserRes.StatusCode,
        ["errorKey"] = dupUserJson["errorKey"]?.DeepClone(),
        ["error"] = dupUserJson["error"]?.DeepClone()
      },
      ["dupEmail"] = new JsonObject
      {
        ["statusCode"] = (int)dupEmailRes.StatusCode,
        ["errorKey"] = dupEmailJson["errorKey"]?.DeepClone(),
        ["error"] = dupEmailJson["error"]?.DeepClone()
      },
      ["analytics"] = spyAnalytics.Drain()
    };
    Assert.True(JsonNode.DeepEquals(expected["signup"], actualSignup), $"signup mismatch: expected {expected["signup"]}, got {actualSignup}");

    // 2. Login: nested envelopes, non-object, malformed JSON, invalid creds, push notify, reset token + 2FA deferred consumption
    using (var badLogin = await rawClient.PostAsync(root + "/log-in", RawJson("{broken")))
    {
      Assert.Equal(HttpStatusCode.BadRequest, badLogin.StatusCode);
      Assert.Equal("user.error.badRequest", (await badLogin.Content.ReadFromJsonAsync<JsonNode>())!["errorKey"]!.ToString());
    }

    string[] loginBadPayloads =
    [
      "null",
      "[]",
      "\"str\"",
      "{}",
      JsonSerializer.Serialize(new { user = new { email = "alice@example.org", password = "password123" } }),
      JsonSerializer.Serialize(new { credentials = new { username = "alice", passwordResetToken = "tok" } }),
      JsonSerializer.Serialize(new { email = "nobody@example.org", password = "password123" }),
      JsonSerializer.Serialize(new { email = "alice@example.org", password = "wrongpassword" })
    ];
    spyAnalytics.Drain();
    var actualLoginErrors = new JsonArray();
    foreach (var payload in loginBadPayloads)
    {
      using var res = await rawClient.PostAsync(root + "/log-in", RawJson(payload));
      var json = (await res.Content.ReadFromJsonAsync<JsonObject>())!;
      actualLoginErrors.Add(new JsonObject
      {
        ["statusCode"] = (int)res.StatusCode,
        ["errorKey"] = json["errorKey"]?.DeepClone(),
        ["error"] = json["error"]?.DeepClone()
      });
    }
    Assert.True(JsonNode.DeepEquals(expected["loginErrors"], actualLoginErrors), $"loginErrors mismatch: expected {expected["loginErrors"]}, got {actualLoginErrors}");
    Assert.True(JsonNode.DeepEquals(expected["loginErrorAnalytics"], spyAnalytics.Drain()));

    // Attach push subscription to Alice's first device, then log in on a second device -> push sent ONLY to first device!
    using (var scope = application.Services.CreateScope())
    {
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      var phone = await db.Devices.SingleAsync(d => d.UserId == aliceId && d.Name == "Alice Phone");
      phone.PushPlatform = "web";
      phone.HasPushSubscription = true;
      phone.Subscription = JsonSerializer.Serialize(new
      {
        endpoint = "https://push.example.test/sub-alice-phone",
        keys = new { p256dh = "p256-key", auth = "auth-key" }
      });
      await db.SaveChangesAsync();
    }
    spyPush.Drain();
    spyAnalytics.Drain();
    using var pwLogin = await rawClient.PostAsJsonAsync(root + "/log-in", new
    {
      email = "ALICE@EXAMPLE.ORG",
      password = "password123",
      deviceName = "Work Laptop"
    });
    var actualPwLogin = new JsonObject
    {
      ["statusCode"] = (int)pwLogin.StatusCode,
      ["analytics"] = spyAnalytics.Drain(),
      ["pushes"] = spyPush.Drain()
    };
    Assert.True(JsonNode.DeepEquals(expected["passwordLogin"], actualPwLogin), $"passwordLogin mismatch: expected {expected["passwordLogin"]}, got {actualPwLogin}");

    // Reset token login: expired, future, password-preferred (no burn), 2FA 206 (no burn) -> 200 (burn) -> reuse 403
    var rawReset = new string('a', 64);
    var resetDigest = Sha256Hex(rawReset);
    async Task SetRecovery(DateTime issued)
    {
      using var scope = application.Services.CreateScope();
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      await db.Recoveries.Where(r => r.AccountId == aliceId).ExecuteDeleteAsync();
      db.Recoveries.Add(new Recovery { AccountId = aliceId, Digest = resetDigest, Issued = issued });
      await db.SaveChangesAsync();
    }
    async Task<bool> RecoveryExists()
    {
      using var scope = application.Services.CreateScope();
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      return await db.Recoveries.AsNoTracking().AnyAsync(r => r.AccountId == aliceId && r.Digest == resetDigest);
    }

    await SetRecovery(DateTime.UtcNow.AddHours(-2));
    using var expiredReset = await rawClient.PostAsJsonAsync(root + "/log-in", new { email = "alice@example.org", passwordResetToken = rawReset });
    await SetRecovery(DateTime.UtcNow.AddMinutes(1));
    using var futureReset = await rawClient.PostAsJsonAsync(root + "/log-in", new { email = "alice@example.org", passwordResetToken = rawReset });

    await SetRecovery(DateTime.UtcNow);
    spyAnalytics.Drain();
    using var pwWithReset = await rawClient.PostAsJsonAsync(root + "/log-in", new { email = "alice@example.org", password = "password123", passwordResetToken = rawReset });
    var pwWithResetEvents = spyAnalytics.Drain()["events"]!.DeepClone();
    var tokenPreservedAfterPw = await RecoveryExists();

    // Enable 2FA via real route
    (await client.PostAsJsonAsync($"{root}/{aliceId}/verify-two-factor", new { action = "setup" })).EnsureSuccessStatusCode();
    (await client.PostAsJsonAsync($"{root}/{aliceId}/verify-two-factor", new { action = "enable", token = stubTwoFactor.ActiveCode })).EnsureSuccessStatusCode();
    stubTwoFactor.ActiveStep++;

    spyAnalytics.Drain();
    using var reset2faChallenge = await rawClient.PostAsJsonAsync(root + "/log-in", new { email = "alice@example.org", passwordResetToken = rawReset });
    var reset2faChallengeEvents = spyAnalytics.Drain()["events"]!.DeepClone();
    var tokenPreservedAfter206 = await RecoveryExists();

    using var reset2faComplete = await rawClient.PostAsJsonAsync(root + "/log-in", new
    {
      email = "alice@example.org",
      passwordResetToken = rawReset,
      twoFactorToken = stubTwoFactor.ActiveCode
    });
    var reset2faCompleteEvents = spyAnalytics.Drain()["events"]!.DeepClone();
    stubTwoFactor.ActiveStep++;

    using var resetReused = await rawClient.PostAsJsonAsync(root + "/log-in", new
    {
      email = "alice@example.org",
      passwordResetToken = rawReset,
      twoFactorToken = stubTwoFactor.ActiveCode
    });

    // Disable 2FA for subsequent tests
    (await client.PostAsJsonAsync($"{root}/{aliceId}/verify-two-factor", new { action = "disable", token = stubTwoFactor.ActiveCode })).EnsureSuccessStatusCode();
    stubTwoFactor.ActiveStep++;

    var actualResetTokenLogin = new JsonObject
    {
      ["expired"] = new JsonObject { ["statusCode"] = (int)expiredReset.StatusCode, ["errorKey"] = (await expiredReset.Content.ReadFromJsonAsync<JsonNode>())!["errorKey"]!.DeepClone() },
      ["future"] = new JsonObject { ["statusCode"] = (int)futureReset.StatusCode, ["errorKey"] = (await futureReset.Content.ReadFromJsonAsync<JsonNode>())!["errorKey"]!.DeepClone() },
      ["pwWithReset"] = new JsonObject { ["statusCode"] = (int)pwWithReset.StatusCode, ["analytics"] = pwWithResetEvents, ["tokenPreserved"] = tokenPreservedAfterPw },
      ["challenge206"] = new JsonObject
      {
        ["statusCode"] = (int)reset2faChallenge.StatusCode,
        ["body"] = await reset2faChallenge.Content.ReadFromJsonAsync<JsonNode>(),
        ["analytics"] = reset2faChallengeEvents,
        ["tokenPreserved"] = tokenPreservedAfter206
      },
      ["complete200"] = new JsonObject { ["statusCode"] = (int)reset2faComplete.StatusCode, ["analytics"] = reset2faCompleteEvents },
      ["reused"] = new JsonObject { ["statusCode"] = (int)resetReused.StatusCode, ["errorKey"] = (await resetReused.Content.ReadFromJsonAsync<JsonNode>())!["errorKey"]!.DeepClone() }
    };
    Assert.True(JsonNode.DeepEquals(expected["resetTokenLogin"], actualResetTokenLogin), $"resetTokenLogin mismatch: expected {expected["resetTokenLogin"]}, got {actualResetTokenLogin}");

    // Concurrent reset-token login race: only ONE succeeds (200) and ONE fails (403)
    await SetRecovery(DateTime.UtcNow);
    var raced = await Task.WhenAll(
      rawClient.PostAsJsonAsync(root + "/log-in", new { email = "alice@example.org", passwordResetToken = rawReset }),
      rawClient.PostAsJsonAsync(root + "/log-in", new { email = "alice@example.org", passwordResetToken = rawReset }));
    Assert.Equal([200, 403], raced.Select(r => (int)r.StatusCode).Order().ToArray());

    // 3. GET /me (header vs cookie) & GET /:id + plan + pending 2FA + non-GUID JSON 401/403
    bonds.Bond("plans", new StubPlanService());
    var futureExp = DateTime.UtcNow.AddDays(1).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
    var pastExp = DateTime.UtcNow.AddDays(-1).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
    using (var scope = application.Services.CreateScope())
    {
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      var acc = await db.Accounts.SingleAsync(a => a.Id == aliceId);
      acc.Plan = new AccountPlan { AccountId = aliceId, PlanKey = "pro", PlanExpiresAt = futureExp, PlanAutoRenews = true };
      await db.SaveChangesAsync();
    }
    // Create pending 2FA setup (twoFactorEnabled stays false, hasPendingTwoFactor becomes true)
    (await client.PostAsJsonAsync($"{root}/{aliceId}/verify-two-factor", new { action = "setup" })).EnsureSuccessStatusCode();

    using var headerReq = new HttpRequestMessage(HttpMethod.Get, root + "/me");
    headerReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", aliceToken);
    using var meHeaderRes = await rawClient.SendAsync(headerReq);
    var meHeader = (await meHeaderRes.Content.ReadFromJsonAsync<JsonObject>())!;

    using var meCookieRes = await client.GetAsync(root + "/me");
    var meCookie = (await meCookieRes.Content.ReadFromJsonAsync<JsonObject>())!;

    using var readByIdRes = await client.GetAsync($"{root}/{aliceId}");
    var readById = (await readByIdRes.Content.ReadFromJsonAsync<JsonObject>())!;

    using (var scope = application.Services.CreateScope())
    {
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      var planRow = await db.AccountPlans.SingleAsync(p => p.AccountId == aliceId);
      planRow.PlanExpiresAt = pastExp;
      await db.SaveChangesAsync();
    }
    var meExpiredPlan = (await client.GetFromJsonAsync<JsonObject>(root + "/me"))!;

    using (var scope = application.Services.CreateScope())
    {
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      var planRow = await db.AccountPlans.SingleAsync(p => p.AccountId == aliceId);
      planRow.PlanKey = "removed-tier";
      await db.SaveChangesAsync();
    }
    var meFallbackPlan = (await client.GetFromJsonAsync<JsonObject>(root + "/me"))!;

    bonds.Unbond("plans");
    using (var scope = application.Services.CreateScope())
    {
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      await db.Factors.Where(f => f.AccountId == aliceId).ExecuteDeleteAsync();
    }

    var meHeaderPlanCopy = meHeader["plan"]!.AsObject().DeepClone().AsObject();
    meHeaderPlanCopy["expiresAt"] = "FUTURE";
    var actualReads = new JsonObject
    {
      ["meHeaderKeys"] = new JsonArray(meHeader.Select(kv => kv.Key).OrderBy(k => k, StringComparer.Ordinal).Select(k => (JsonNode?)JsonValue.Create(k)).ToArray()),
      ["meHeaderAccessToken"] = meHeader["accessToken"]!.ToString() == aliceToken ? "header-jwt-token" : "mismatch",
      ["meHeaderPlan"] = meHeaderPlanCopy,
      ["meHeaderTwoFactor"] = new JsonObject
      {
        ["twoFactorEnabled"] = meHeader["twoFactorEnabled"]!.DeepClone(),
        ["hasPendingTwoFactor"] = meHeader["hasPendingTwoFactor"]!.DeepClone()
      },
      ["meCookieKeys"] = new JsonArray(meCookie.Select(kv => kv.Key).OrderBy(k => k, StringComparer.Ordinal).Select(k => (JsonNode?)JsonValue.Create(k)).ToArray()),
      ["meCookieHasToken"] = meCookie.ContainsKey("accessToken"),
      ["readByIdKeys"] = new JsonArray(readById.Select(kv => kv.Key).OrderBy(k => k, StringComparer.Ordinal).Select(k => (JsonNode?)JsonValue.Create(k)).ToArray()),
      ["readByIdHasUser"] = readById.ContainsKey("user"),
      ["readByIdHasToken"] = readById.ContainsKey("accessToken"),
      ["readMissing"] = expected["reads"]!["readMissing"]!.DeepClone(),
      ["expiredPlanIsExpired"] = meExpiredPlan["plan"]!["isExpired"]!.DeepClone(),
      ["fallbackPlan"] = meFallbackPlan["plan"]!.DeepClone()
    };
    Assert.True(JsonNode.DeepEquals(expected["reads"], actualReads), $"reads mismatch: expected {expected["reads"]}, got {actualReads}");

    // Non-GUID IDs return structured JSON 401/403 (no :guid bare-404 trap)
    using (var unauthNonGuid = await rawClient.GetAsync(root + "/not-a-guid"))
    {
      Assert.Equal(HttpStatusCode.Unauthorized, unauthNonGuid.StatusCode);
      var json = (await unauthNonGuid.Content.ReadFromJsonAsync<JsonNode>())!;
      Assert.Equal("resource.error.unauthorized", json["errorKey"]!.ToString());
      Assert.Equal("Unauthorized.", json["error"]!.ToString());
    }
    using (var forbidNonGuid = await client.GetAsync(root + "/not-a-guid"))
    {
      Assert.Equal(HttpStatusCode.Forbidden, forbidNonGuid.StatusCode);
      var json = (await forbidNonGuid.Content.ReadFromJsonAsync<JsonNode>())!;
      Assert.Equal("resource.error.forbidden", json["errorKey"]!.ToString());
      Assert.Equal("Forbidden.", json["error"]!.ToString());
    }
    // :id == "me" alias works on PATCH /api/users/me
    using (var patchMe = await client.PatchAsJsonAsync(root + "/me", new { name = "Alice" }))
    {
      Assert.Equal(HttpStatusCode.OK, patchMe.StatusCode);
    }

    // 4. PATCH /:id — all fields, errors, email re-auth, oauthData, noUpdatableFields, analytics, rateLimitEmailChange
    using var bobSignup = await bobClient.PostAsJsonAsync(root, new { username = "bob", email = "bob@example.org", password = "password123" });
    bobSignup.EnsureSuccessStatusCode();
    var bobId = Guid.Parse((await bobSignup.Content.ReadFromJsonAsync<JsonNode>())!["props"]!["id"]!.ToString());

    using (var badPatch = await client.PatchAsync($"{root}/{aliceId}", RawJson("{broken")))
    {
      Assert.Equal(HttpStatusCode.BadRequest, badPatch.StatusCode);
      Assert.Equal("user.error.badRequest", (await badPatch.Content.ReadFromJsonAsync<JsonNode>())!["errorKey"]!.ToString());
    }

    (string Label, object Body)[] patchCases =
    [
      ("empty", new { }),
      ("ignoredPrivileged", new { twoFactorEnabled = false, emailVerified = true }),
      ("emptyUsername", new { username = "   " }),
      ("badUsername", new { username = "bad!user" }),
      ("takenUsername", new { username = "bob" }),
      ("validUsername", new { username = "alice_new" }),
      ("name", new { name = "Alice Updated" }),
      ("badEmail", new { email = "not-an-email" }),
      ("takenEmail", new { email = "bob@example.org" }),
      ("sameEmailNoPw", new { email = "ALICE@example.org" }),
      ("newEmailNoPw", new { email = "alice2@example.org" }),
      ("newEmailWrongPw", new { email = "alice2@example.org", currentPassword = "wrong" }),
      ("newEmailOkPw", new { email = "alice2@example.org", currentPassword = "password123" }),
      ("clearEmailNoPw", new { email = "" }),
      ("clearEmailOkPw", new { email = "", currentPassword = "password123" }),
      ("avatarTooLarge", new { avatar = new string('a', 262145) }),
      ("avatarValid", new { avatar = "data:image/png;base64,AAAA" }),
      ("avatarClearEmpty", new { avatar = "" }),
      ("bioTooLong", new { bio = new string('b', 1001) }),
      ("bioValid", new { bio = "Hello bio" }),
      ("bioEmpty", new { bio = "" }),
      ("bioClearNull", new { bio = (string?)null }),
      ("oauthDataNull", new { oauthData = (object?)null }),
      ("oauthDataString", new { oauthData = "bad" }),
      ("oauthDataArray", new { oauthData = Array.Empty<int>() }),
      ("oauthDataValid", new { oauthData = new { theme = "dark", flags = new { beta = true } } })
    ];

    var actualPatch = new JsonArray();
    foreach (var (label, body) in patchCases)
    {
      spyAnalytics.Drain();
      using var res = await client.PatchAsJsonAsync($"{root}/{aliceId}", body);
      var json = (await res.Content.ReadFromJsonAsync<JsonObject>())!;
      JsonObject? props = json["props"] is JsonObject p ? p.DeepClone().AsObject() : null;
      if (props != null && props.ContainsKey("updatedAt")) props["updatedAt"] = "TS";
      actualPatch.Add(new JsonObject
      {
        ["label"] = label,
        ["statusCode"] = (int)res.StatusCode,
        ["errorKey"] = json["errorKey"]?.DeepClone(),
        ["error"] = json["error"]?.DeepClone(),
        ["props"] = props,
        ["analytics"] = spyAnalytics.Drain()["events"]!.DeepClone()
      });
    }
    Assert.True(JsonNode.DeepEquals(expected["patch"], actualPatch), $"patch mismatch: expected {expected["patch"]}, got {actualPatch}");

    var afterPatchSelf = (await client.GetFromJsonAsync<JsonObject>(root + "/me"))!;
    Assert.Equal(expected["patchSelfStripsOAuthData"]!.GetValue<bool>(), !afterPatchSelf["props"]!.AsObject().ContainsKey("oauthData"));

    // rateLimitEmailChange: 10 email requests succeed, 11th returns 429; non-email update still succeeds!
    bonds.Bond("rate-limit", new MemoryRateLimit());
    var emailLimitStatuses = new JsonArray();
    for (int i = 0; i < 11; i++)
    {
      using var res = await client.PatchAsJsonAsync($"{root}/{aliceId}", new { email = "" });
      emailLimitStatuses.Add((int)res.StatusCode);
    }
    using var nonEmailRes = await client.PatchAsJsonAsync($"{root}/{aliceId}", new { name = "Alice Updated" });
    bonds.Unbond("rate-limit");
    var actualEmailLimit = new JsonObject
    {
      ["statuses"] = emailLimitStatuses,
      ["nonEmailPassed"] = nonEmailRes.StatusCode == HttpStatusCode.OK
    };
    Assert.True(JsonNode.DeepEquals(expected["emailChangeRateLimit"], actualEmailLimit), $"emailChangeRateLimit mismatch: expected {expected["emailChangeRateLimit"]}, got {actualEmailLimit}");

    // 5. OAuth login (deviceName, bio, SSRF avatar rejection, oauthData, analytics) + passwordless email & password updates
    spyAnalytics.Drain();
    stubOAuth.Profile = new JsonObject
    {
      ["oauthServer"] = "github",
      ["oauthId"] = "gh-42",
      ["username"] = "octocat@github",
      ["name"] = "Octo Cat",
      ["email"] = "octo@example.org",
      ["emailVerified"] = true,
      ["bio"] = "GitHub bio",
      ["avatar"] = "http://127.0.0.1/evil.png",
      ["oauthData"] = new JsonObject { ["login"] = "octocat", ["plan"] = "pro" }
    };
    using var oauthCreate = await oauthClient.PostAsJsonAsync(root + "/log-in/oauth", new
    {
      server = "github",
      code = "code1",
      deviceName = "OAuth Laptop"
    });
    var oauthCreateJson = (await oauthCreate.Content.ReadFromJsonAsync<JsonObject>())!;
    var oauthId = Guid.Parse(oauthCreateJson["props"]!["id"]!.ToString());
    var oauthCreateAnalytics = spyAnalytics.Drain();
    var oauthDeviceName = spyDevice.CreatedNames.Last(x => x.UserId == oauthId).DeviceName;

    using (var scope = application.Services.CreateScope())
    {
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      var storedOAuth = await db.Accounts.AsNoTracking().SingleAsync(a => a.Id == oauthId);
      Assert.NotNull(storedOAuth.OAuthData);
      Assert.Contains("octocat", storedOAuth.OAuthData);
    }

    using var oauthAgain = await rawClient.PostAsJsonAsync(root + "/log-in/oauth", new
    {
      server = "github",
      code = "code2",
      deviceName = "OAuth Tablet"
    });
    var oauthAgainAnalytics = spyAnalytics.Drain()["events"]!.DeepClone();

    // Passwordless OAuth account changes email WITHOUT currentPassword
    using var oauthEmailPatch = await oauthClient.PatchAsJsonAsync($"{root}/{oauthId}", new { email = "octo-new@example.org" });
    var oauthEmailJson = (await oauthEmailPatch.Content.ReadFromJsonAsync<JsonObject>())!;
    var oauthEmailProps = oauthEmailJson["props"]!.AsObject().DeepClone().AsObject();
    oauthEmailProps["updatedAt"] = "TS";

    // Passwordless OAuth account sets password WITHOUT currentPassword + clears outstanding Recoveries + emits user.password_changed
    using (var scope = application.Services.CreateScope())
    {
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      db.Recoveries.Add(new Recovery { AccountId = oauthId, Digest = Sha256Hex("outstanding-token"), Issued = DateTime.UtcNow });
      await db.SaveChangesAsync();
    }
    using (var badPwPatch = await oauthClient.PatchAsync($"{root}/{oauthId}/password", RawJson("{bad")))
    {
      Assert.Equal(HttpStatusCode.BadRequest, badPwPatch.StatusCode);
      Assert.Equal("user.error.badRequest", (await badPwPatch.Content.ReadFromJsonAsync<JsonNode>())!["errorKey"]!.ToString());
    }
    spyAnalytics.Drain();
    using var oauthSetPw = await oauthClient.PatchAsJsonAsync($"{root}/{oauthId}/password", new { newPassword = "new-oauth-password" });
    var oauthSetPwBody = (await oauthSetPw.Content.ReadFromJsonAsync<JsonNode>())!;
    var oauthSetPwAnalytics = spyAnalytics.Drain()["events"]!.DeepClone();
    bool oauthResetCleared;
    using (var scope = application.Services.CreateScope())
    {
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      oauthResetCleared = !await db.Recoveries.AsNoTracking().AnyAsync(r => r.AccountId == oauthId);
    }

    var actualOAuth = new JsonObject
    {
      ["createStatus"] = (int)oauthCreate.StatusCode,
      ["createHasOAuthDataInResp"] = oauthCreateJson["props"]!.AsObject().ContainsKey("oauthData"),
      ["createAvatarRejected"] = oauthCreateJson["props"]!["avatar"] == null,
      ["createBio"] = oauthCreateJson["props"]!["bio"]?.DeepClone(),
      ["deviceName"] = oauthDeviceName,
      ["createAnalytics"] = oauthCreateAnalytics,
      ["againStatus"] = (int)oauthAgain.StatusCode,
      ["againAnalytics"] = oauthAgainAnalytics,
      ["emailPatchWithoutPw"] = new JsonObject { ["statusCode"] = (int)oauthEmailPatch.StatusCode, ["props"] = oauthEmailProps },
      ["setPasswordWithoutCurrent"] = new JsonObject
      {
        ["statusCode"] = (int)oauthSetPw.StatusCode,
        ["body"] = oauthSetPwBody,
        ["resetCleared"] = oauthResetCleared,
        ["analytics"] = oauthSetPwAnalytics
      }
    };
    Assert.True(JsonNode.DeepEquals(expected["oauth"], actualOAuth), $"oauth mismatch: expected {expected["oauth"]}, got {actualOAuth}");
    Assert.Equal(HttpStatusCode.OK, (await rawClient.PostAsJsonAsync(root + "/log-in", new { email = "octo-new@example.org", password = "new-oauth-password" })).StatusCode);

    // 6. DELETE /:id calls external bonded IDeviceService.DeleteByUserId & IPaymentRecords.DeleteByUserId
    spyDevice.DeletedUsers.Clear();
    spyPayments.DeletedUsers.Clear();
    spyAnalytics.Drain();
    using var delRes = await bobClient.DeleteAsync($"{root}/{bobId}");
    var delBody = (await delRes.Content.ReadFromJsonAsync<JsonObject>())!;
    var actualDel = new JsonObject
    {
      ["statusCode"] = (int)delRes.StatusCode,
      ["hasId"] = delBody["props"]!["id"]!.ToString() == bobId.ToString(),
      ["calledDeviceDelete"] = spyDevice.DeletedUsers.Contains(bobId),
      ["calledPaymentDelete"] = spyPayments.DeletedUsers.Contains(bobId),
      ["analytics"] = spyAnalytics.Drain()["events"]!.DeepClone()
    };
    Assert.True(JsonNode.DeepEquals(expected["del"], actualDel), $"del mismatch: expected {expected["del"]}, got {actualDel}");

    // 7. Users.GetPublicProfiles
    using (var scope = application.Services.CreateScope())
    {
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      var emptyProfiles = await Users.GetPublicProfiles(db, []);
      var loadedProfiles = await Users.GetPublicProfiles(db, [aliceId, aliceId, oauthId, Guid.NewGuid()]);
      var alicePublicJson = JsonSerializer.SerializeToNode(loadedProfiles[aliceId], JsonSerializerOptions.Web)!.AsObject();
      var actualPublicProfiles = new JsonObject
      {
        ["emptySize"] = emptyProfiles.Count,
        ["loadedCount"] = loadedProfiles.Count,
        ["aliceKeys"] = new JsonArray(alicePublicJson.Select(kv => kv.Key).OrderBy(k => k, StringComparer.Ordinal).Select(k => (JsonNode?)JsonValue.Create(k)).ToArray()),
        ["aliceUsername"] = loadedProfiles[aliceId].Username,
        ["aliceName"] = loadedProfiles[aliceId].Name,
        ["oauthBio"] = loadedProfiles[oauthId].Bio
      };
      Assert.True(JsonNode.DeepEquals(expected["publicProfiles"], actualPublicProfiles), $"publicProfiles mismatch: expected {expected["publicProfiles"]}, got {actualPublicProfiles}");
    }

    // 8. Users.ProvisionUser
    static JsonObject TrimProv(ProvisionUserResult r) => new()
    {
      ["status"] = r.Status,
      ["hasPassword"] = r.HasPassword,
      ["reason"] = r.Reason,
      ["errorKey"] = r.ErrorKey,
      ["error"] = r.Error
    };
    using (var scope = application.Services.CreateScope())
    {
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      var hasher = scope.ServiceProvider.GetRequiredService<Passwords>();
      var translation = scope.ServiceProvider.GetRequiredService<Translation>();
      var oauthUsername = oauthCreateJson["props"]!["username"]!.ToString();

      var p1 = await Users.ProvisionUser(db, hasher, new(new(Username: "seed_author", Name: "Seed Author")), translation);
      var p1Again = await Users.ProvisionUser(db, hasher, new(new(Username: "seed_author", Name: "Ignored"), Password: "should-not-overwrite"), translation);
      var p2 = await Users.ProvisionUser(db, hasher, new(new(Username: "svc_user", Email: "Svc@Example.org"), Password: "service-password"), translation);
      var pConflict = await Users.ProvisionUser(db, hasher, new(new(Username: "seed_author", Email: "svc@example.org")), translation);
      var pNoId = await Users.ProvisionUser(db, hasher, new(new(Name: "Anon")), translation);
      var pBadUser = await Users.ProvisionUser(db, hasher, new(new(Username: "bad!user")), translation);
      var pShortPw = await Users.ProvisionUser(db, hasher, new(new(Username: "pw_short"), Password: "123"), translation);
      var pLongPw = await Users.ProvisionUser(db, hasher, new(new(Username: "pw_long"), Password: new string('a', 1025)), translation);
      var pBadEmail = await Users.ProvisionUser(db, hasher, new(new(Email: "not-email")), translation);
      var pCompleteMissing = await Users.ProvisionUser(db, hasher, new(new(Username: "seed_author"), CompleteId: Guid.NewGuid().ToString()), translation);
      var pCompleteMismatch = await Users.ProvisionUser(db, hasher, new(new(Username: "wrong_user"), CompleteId: p1.Id!.Value.ToString()), translation);
      var pCompleteOAuth = await Users.ProvisionUser(db, hasher, new(new(Username: oauthUsername), CompleteId: oauthId.ToString()), translation);
      var pCompleteAddPw = await Users.ProvisionUser(db, hasher, new(new(Username: "seed_author"), Password: "completed-password", CompleteId: p1.Id!.Value.ToString()), translation);
      var pCompleteAlreadyHasPw = await Users.ProvisionUser(db, hasher, new(new(Username: "seed_author"), Password: "second-password", CompleteId: p1.Id!.Value.ToString()), translation);

      var actualProvision = new JsonObject
      {
        ["createdNoPw"] = TrimProv(p1),
        ["existingIdempotent"] = TrimProv(p1Again),
        ["sameId"] = p1.Id == p1Again.Id,
        ["createdWithPw"] = TrimProv(p2),
        ["conflict"] = TrimProv(pConflict),
        ["noId"] = TrimProv(pNoId),
        ["badUser"] = TrimProv(pBadUser),
        ["shortPw"] = TrimProv(pShortPw),
        ["longPw"] = TrimProv(pLongPw),
        ["badEmail"] = new JsonObject { ["status"] = pBadEmail.Status, ["reason"] = pBadEmail.Reason, ["errorKey"] = pBadEmail.ErrorKey },
        ["completeMissing"] = TrimProv(pCompleteMissing),
        ["completeMismatch"] = TrimProv(pCompleteMismatch),
        ["completeOAuth"] = TrimProv(pCompleteOAuth),
        ["completeAddPw"] = TrimProv(pCompleteAddPw),
        ["completeAlreadyHasPw"] = TrimProv(pCompleteAlreadyHasPw)
      };
      Assert.True(JsonNode.DeepEquals(expected["provision"], actualProvision), $"provision mismatch: expected {expected["provision"]}, got {actualProvision}");
    }

    // 9. Accounts helpers: CreateAccount, SignIn, CheckPassword, IssueSession
    static JsonObject TrimAcc(AccountResult r) => r.Ok
      ? new JsonObject { ["ok"] = true, ["hasToken"] = !string.IsNullOrEmpty(r.Token), ["username"] = r.User!["username"]?.DeepClone() }
      : new JsonObject { ["ok"] = false, ["reason"] = r.Reason, ["field"] = r.Field, ["statusCode"] = r.StatusCode, ["errorKey"] = r.ErrorKey, ["message"] = r.Message };

    using (var scope = application.Services.CreateScope())
    {
      var sp = scope.ServiceProvider;
      var db = sp.GetRequiredService<Store>();
      var hasher = sp.GetRequiredService<Passwords>();
      var sessions = sp.GetRequiredService<Sessions>();
      var clock = sp.GetRequiredService<TimeProvider>();
      var push = sp.GetRequiredService<PushNotifications>();
      var translation = sp.GetRequiredService<Translation>();
      HttpContext Ctx() => new DefaultHttpContext { RequestServices = sp };

      var accCreateFail = await Accounts.CreateAccount(new("password123", Username: "bad!acc"), Ctx(), db, hasher, sessions, bonds, translation);
      var accCreated = await Accounts.CreateAccount(new("password123", Username: "helper_user", Email: "helper@example.org", DeviceName: "Helper"), Ctx(), db, hasher, sessions, bonds, translation);
      var accDup = await Accounts.CreateAccount(new("password123", Username: "helper_user"), Ctx(), db, hasher, sessions, bonds, translation);
      var accSignInBad = await Accounts.SignIn(new("wrong", Email: "helper@example.org"), Ctx(), db, hasher, sessions, bonds, clock, push, translation);
      var accSignInOk = await Accounts.SignIn(new("password123", Email: "helper@example.org"), Ctx(), db, hasher, sessions, bonds, clock, push, translation);

      var helperId = Guid.Parse(accCreated.User!["id"]!.ToString());
      using (var setupReq = new HttpRequestMessage(HttpMethod.Post, $"{root}/{helperId}/verify-two-factor") { Content = JsonContent.Create(new { action = "setup" }) })
      {
        setupReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accCreated.Token);
        (await rawClient.SendAsync(setupReq)).EnsureSuccessStatusCode();
      }
      using (var enableReq = new HttpRequestMessage(HttpMethod.Post, $"{root}/{helperId}/verify-two-factor") { Content = JsonContent.Create(new { action = "enable", token = stubTwoFactor.ActiveCode }) })
      {
        enableReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accCreated.Token);
        (await rawClient.SendAsync(enableReq)).EnsureSuccessStatusCode();
      }
      stubTwoFactor.ActiveStep++;
      db.ChangeTracker.Clear();

      var accSignIn2fa = await Accounts.SignIn(new("password123", Email: "helper@example.org"), Ctx(), db, hasher, sessions, bonds, clock, push, translation);
      var accSignIn2faBad = await Accounts.SignIn(new("password123", Email: "helper@example.org", TwoFactorToken: "000000"), Ctx(), db, hasher, sessions, bonds, clock, push, translation);

      var pwCheckTrue = await Accounts.CheckPassword(helperId, "password123", db, hasher);
      var pwCheckFalse = await Accounts.CheckPassword(helperId, "nope", db, hasher);
      var pwCheckMissing = await Accounts.CheckPassword(Guid.NewGuid(), "password123", db, hasher);

      var issuedTok = await Accounts.IssueSession(helperId, Ctx(), db, sessions, deviceName: "Issued");
      using (var verifyIssued = new HttpRequestMessage(HttpMethod.Get, root + "/me"))
      {
        verifyIssued.Headers.Authorization = new AuthenticationHeaderValue("Bearer", issuedTok);
        Assert.Equal(HttpStatusCode.OK, (await rawClient.SendAsync(verifyIssued)).StatusCode);
      }

      var actualAccounts = new JsonObject
      {
        ["createFail"] = TrimAcc(accCreateFail),
        ["created"] = TrimAcc(accCreated),
        ["dup"] = TrimAcc(accDup),
        ["signInBad"] = TrimAcc(accSignInBad),
        ["signInOk"] = TrimAcc(accSignInOk),
        ["signIn2fa"] = TrimAcc(accSignIn2fa),
        ["signIn2faBad"] = TrimAcc(accSignIn2faBad),
        ["pwCheck"] = new JsonObject
        {
          ["pwCheckTrue"] = pwCheckTrue,
          ["pwCheckFalse"] = pwCheckFalse,
          ["pwCheckMissing"] = pwCheckMissing
        },
        ["issuedHasToken"] = !string.IsNullOrEmpty(issuedTok)
      };
      Assert.True(JsonNode.DeepEquals(expected["accounts"], actualAccounts), $"accounts mismatch: expected {expected["accounts"]}, got {actualAccounts}");
    }

    // 10. Bonded Translation override
    var i18n = application.Services.GetRequiredService<Translation>();
    var customTranslator = new SimpleTranslator();
    customTranslator.AddTranslations("en", new JsonObject
    {
      ["user.error.invalidCredentials"] = "Custom invalid login message.",
      ["resource.error.unauthorized"] = "Custom unauthorized message."
    });
    i18n.SetProvider(customTranslator);

    using var customLogin = await rawClient.PostAsJsonAsync(root + "/log-in", new { email = "none@example.org", password = "wrong" });
    using var customMe = await rawClient.GetAsync(root + "/me");
    var actualI18n = new JsonObject
    {
      ["loginError"] = (await customLogin.Content.ReadFromJsonAsync<JsonNode>())!["error"]!.DeepClone(),
      ["meError"] = (await customMe.Content.ReadFromJsonAsync<JsonNode>())!["error"]!.DeepClone()
    };
    Assert.True(JsonNode.DeepEquals(expected["i18n"], actualI18n), $"i18n mismatch: expected {expected["i18n"]}, got {actualI18n}");
  }
}
