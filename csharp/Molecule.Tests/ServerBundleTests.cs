using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Molecule.Api;
using Molecule.Core;
using Xunit;

namespace Molecule.Tests;

public sealed class ServerBundleTests
{
  sealed class MemoryStore(Dictionary<string, JsonObject> rows) : IDataStore
  {
    public Task<JsonObject?> FindById(string table, object id) =>
      Task.FromResult(rows.TryGetValue(id.ToString()!, out var row) ? (JsonObject)row.DeepClone() : null);
    public Task<JsonObject?> FindOne(string table, JsonElement where) => Task.FromResult<JsonObject?>(null);
    public Task<JsonArray> FindMany(string table, JsonElement options = default) => Task.FromResult(new JsonArray());
    public Task<long> Count(string table, JsonElement where = default) => Task.FromResult(0L);
    public Task<MutationResult> Create(string table, JsonObject data) => Task.FromResult(new MutationResult(data, 1));
    public Task<MutationResult> UpdateById(string table, object id, JsonObject data) => Task.FromResult(new MutationResult(data, 1));
    public Task<MutationResult> UpdateMany(string table, JsonElement where, JsonObject data) => Task.FromResult(new MutationResult(null, 0));
    public Task<MutationResult> DeleteById(string table, object id) => Task.FromResult(new MutationResult(null, 1));
    public Task<MutationResult> DeleteMany(string table, JsonElement where) => Task.FromResult(new MutationResult(null, 0));
  }

  sealed class DummyPool : ISqlPool
  {
    public Task<SqlResult> Query(string text, params object?[] values) => Task.FromResult(new SqlResult([], 0));
    public Task<ISqlConnection> Connect() => throw new NotSupportedException();
    public Task End() => Task.CompletedTask;
    public SqlPoolStats? Stats() => new(0, 0, 0);
  }

  static IConfiguration Env(Dictionary<string, string?> values) =>
    new ConfigurationBuilder().AddInMemoryCollection(values).Build();

  static DefaultHttpContext MakeContext(string method, string path, string? contentType = null, string? body = null)
  {
    var ctx = new DefaultHttpContext();
    ctx.Request.Method = method;
    ctx.Request.Path = path;
    ctx.Response.Body = new MemoryStream();
    if (contentType != null) ctx.Request.ContentType = contentType;
    if (body != null)
    {
      var bytes = Encoding.UTF8.GetBytes(body);
      ctx.Request.Body = new MemoryStream(bytes);
      ctx.Request.ContentLength = bytes.Length;
    }
    return ctx;
  }

  static async Task<string> ReadResponseAsync(DefaultHttpContext ctx)
  {
    ctx.Response.Body.Position = 0;
    using var reader = new StreamReader(ctx.Response.Body, Encoding.UTF8);
    return await reader.ReadToEndAsync();
  }

  [Fact]
  public async Task BondsDefaultExpressMatchesPublishedContract()
  {
    var expected = await Published.RunJson("server-bundles.mjs", "{\"mode\":\"bonds-default-express\"}");

    var authed = MakeContext("GET", "/items/r1");
    authed.Items["session.userId"] = "u-42";
    var unauthed = MakeContext("GET", "/items/r1");

    Assert.Equal(expected["uidAuthed"]!.GetValue<string>(), DefaultBonds.GetUserId(authed));
    Assert.Null(DefaultBonds.GetUserId(unauthed));
    Assert.Equal(expected["reqAuthed"]!.GetValue<string>(), await DefaultBonds.RequireUserAsync(authed));
    Assert.Null(await DefaultBonds.RequireUserAsync(unauthed));
    Assert.Equal(expected["unauthedStatus"]!.GetValue<int>(), unauthed.Response.StatusCode);
    var unauthedBody = JsonNode.Parse(await ReadResponseAsync(unauthed))!.AsObject();
    Assert.Equal(expected["unauthedError"]!.GetValue<string>(), unauthedBody["error"]!.GetValue<string>());

    var authMw = DefaultBonds.RequireAuth();
    var passCalled = false;
    await authMw(authed, _ => { passCalled = true; return Task.CompletedTask; });
    Assert.Equal(expected["authPassCalled"]!.GetValue<bool>(), passCalled);

    var failCtx = MakeContext("GET", "/private");
    var failCalled = false;
    await authMw(failCtx, _ => { failCalled = true; return Task.CompletedTask; });
    Assert.Equal(expected["authFailCalled"]!.GetValue<bool>(), failCalled);
    Assert.Equal(expected["authFailStatus"]!.GetValue<int>(), failCtx.Response.StatusCode);

    var store = new MemoryStore(new()
    {
      ["r1"] = new JsonObject { ["id"] = "r1", ["owner_id"] = "u-42", ["user_id"] = "u-42", ["title"] = "mine" },
      ["r2"] = new JsonObject { ["id"] = "r2", ["owner_id"] = "u-99", ["user_id"] = "u-99", ["title"] = "other" },
    });
    var ownHit = await DefaultBonds.RequireOwnershipAsync(store, "items", "r1", "u-42");
    var ownOther = await DefaultBonds.RequireOwnershipAsync(store, "items", "r2", "u-42");
    var ownMissing = await DefaultBonds.RequireOwnershipAsync(store, "items", "r3", "u-42");
    var userOwnHit = await DefaultBonds.RequireUserOwnershipAsync(store, "prefs", "r1", "u-42");
    var userOwnOther = await DefaultBonds.RequireUserOwnershipAsync(store, "prefs", "r2", "u-42");

    Assert.Equal(expected["ownHit"]!["ok"]!.GetValue<bool>(), ownHit.Ok);
    Assert.Equal(expected["ownHit"]!["title"]!.GetValue<string>(), ownHit.Row!["title"]!.GetValue<string>());
    Assert.Equal(expected["ownOther"]!["ok"]!.GetValue<bool>(), ownOther.Ok);
    Assert.Equal(expected["ownOther"]!["status"]!.GetValue<int>(), ownOther.Status);
    Assert.Equal(expected["ownMissing"]!["ok"]!.GetValue<bool>(), ownMissing.Ok);
    Assert.Equal(expected["userOwnHit"]!["ok"]!.GetValue<bool>(), userOwnHit.Ok);
    Assert.Equal(expected["userOwnOther"]!["status"]!.GetValue<int>(), userOwnOther.Status);

    Assert.Equal(expected["validId"]!.GetValue<bool>(), DefaultBonds.IsValidIdParam("abc"));
    Assert.Equal(expected["emptyId"]!.GetValue<bool>(), DefaultBonds.IsValidIdParam(""));
    Assert.Equal(expected["validUuid"]!.GetValue<bool>(), DefaultBonds.IsValidUuidParam("550e8400-e29b-41d4-a716-446655440000"));
    Assert.Equal(expected["badUuid"]!.GetValue<bool>(), DefaultBonds.IsValidUuidParam("not-a-uuid"));

    // Dev fallback vs production loud wiring
    Assert.Equal("@molecule/api-emails-capture", DefaultBonds.ResolveExpressProvider("emails", Env(new() { ["NODE_ENV"] = "development" })));
    Assert.Equal("@molecule/api-emails-mailgun", DefaultBonds.ResolveExpressProvider("emails", Env(new() { ["NODE_ENV"] = "production" })));

    // Plan catalog derivation
    var plans = DefaultBonds.DerivePlansFromTiers(
      [new PricingTier("pro", [new PricingTierPrice("price_123", "month", "$10")], "Pro")],
      new Dictionary<string, string> { ["free"] = "free", ["proMonthly"] = "pro_monthly" });
    Assert.True(plans.ContainsKey("pro_monthly"));
    Assert.Equal("price_123", plans["pro_monthly"].PlatformPriceIds[0]);
  }

  [Fact]
  public async Task BondsDefaultHonoMatchesPublishedContract()
  {
    var expected = await Published.RunJson("server-bundles.mjs", "{\"mode\":\"bonds-default-hono\"}");
    var bonds = new Bonds([]);

    var exDb = Assert.Throws<InvalidOperationException>(() =>
      DefaultBonds.Setup(new DefaultBondsOptions(
        MiddlewareFlavor.Hono, bonds, Env(new() { ["JWT_HMAC_SECRET"] = "0123456789abcdef0123456789abcdef" }),
        Pool: new DummyPool())));
    Assert.Equal(expected["errors"]!["mismatchedDb"]!.GetValue<string>(), exDb.Message);

    var exSecret = Assert.Throws<InvalidOperationException>(() =>
      DefaultBonds.Setup(new DefaultBondsOptions(MiddlewareFlavor.Hono, bonds, Env([]))));
    Assert.Equal(expected["errors"]!["missingSecret"]!.GetValue<string>(), exSecret.Message);

    DefaultBonds.Setup(new DefaultBondsOptions(
      MiddlewareFlavor.Hono,
      bonds,
      Env(new() { ["JWT_HMAC_SECRET"] = "0123456789abcdef0123456789abcdef", ["APP_ORIGIN"] = "https://app.example.com" })));
    Assert.Equal(expected["bonded"]!["config"]!.GetValue<bool>(), bonds.IsBonded("config"));
    Assert.Equal(expected["bonded"]!["password"]!.GetValue<bool>(), bonds.IsBonded("password"));
    Assert.Equal(expected["bonded"]!["email"]!.GetValue<bool>(), bonds.IsBonded("email"));
    Assert.Equal(expected["bonded"]!["rateLimit"]!.GetValue<bool>(), bonds.IsBonded("rate-limit"));
    Assert.Equal(expected["bonded"]!["email"]!.GetValue<bool>(), bonds.IsBonded("email"));
    Assert.Equal(expected["bonded"]!["bodyParser"]!.GetValue<bool>(), bonds.IsBonded("middleware:body-parser"));
    Assert.Equal(expected["bonded"]!["cookieParser"]!.GetValue<bool>(), bonds.IsBonded("middleware:cookie-parser"));
    Assert.Equal(expected["bonded"]!["cors"]!.GetValue<bool>(), bonds.IsBonded("middleware:cors"));
  }

  [Fact]
  public async Task ServerDefaultExpressMatchesPublishedContract()
  {
    var expected = await Published.RunJson("server-bundles.mjs", "{\"mode\":\"server-default-express\"}");

    var tagged = DefaultServer.ClassifyTaggedError(new MoleculeTaggedException(503, "config.notConfigured", "Set STRIPE_SECRET_KEY"));
    Assert.NotNull(tagged);
    Assert.Equal(expected["tagged"]!["statusCode"]!.GetValue<int>(), tagged!.StatusCode);
    Assert.Equal(expected["tagged"]!["errorKey"]!.GetValue<string>(), tagged.ErrorKey);
    Assert.Equal(expected["tagged"]!["message"]!.GetValue<string>(), tagged.Message);

    Assert.Null(DefaultServer.ClassifyTaggedError(new JsonObject { ["statusCode"] = 502, ["message"] = "aws error" }));

    var parseErr = DefaultServer.ClassifyTaggedError(new JsonObject { ["type"] = "entity.parse.failed" });
    Assert.Equal(expected["parseFailed"]!["statusCode"]!.GetValue<int>(), parseErr!.StatusCode);
    var tooLarge = DefaultServer.ClassifyTaggedError(new JsonObject { ["type"] = "entity.too.large" });
    Assert.Equal(expected["tooLarge"]!["statusCode"]!.GetValue<int>(), tooLarge!.StatusCode);
    var badEnc = DefaultServer.ClassifyTaggedError(new JsonObject { ["type"] = "encoding.unsupported" });
    Assert.Equal(expected["badEncoding"]!["statusCode"]!.GetValue<int>(), badEnc!.StatusCode);
    var badCs = DefaultServer.ClassifyTaggedError(new JsonObject { ["type"] = "charset.unsupported" });
    Assert.Equal(expected["badCharset"]!["statusCode"]!.GetValue<int>(), badCs!.StatusCode);

    var unauthCtx = MakeContext("GET", "/api/me");
    await DefaultServer.WriteSanitizedErrorAsync(unauthCtx, "Unauthorized.");
    Assert.Equal(expected["unauth"]!["status"]!.GetValue<int>(), unauthCtx.Response.StatusCode);
    Assert.Equal(expected["unauth"]!["body"]!.GetValue<string>(), await ReadResponseAsync(unauthCtx));

    var taggedCtx = MakeContext("POST", "/api/pay");
    await DefaultServer.WriteSanitizedErrorAsync(taggedCtx, new MoleculeTaggedException(503, "config.notConfigured", "Missing key"));
    Assert.Equal(expected["taggedResp"]!["status"]!.GetValue<int>(), taggedCtx.Response.StatusCode);
    var taggedBody = JsonNode.Parse(await ReadResponseAsync(taggedCtx))!.AsObject();
    Assert.Equal(expected["taggedResp"]!["body"]!["errorKey"]!.GetValue<string>(), taggedBody["errorKey"]!.GetValue<string>());

    var intCtx = MakeContext("GET", "/api/secret");
    await DefaultServer.WriteSanitizedErrorAsync(intCtx, new InvalidOperationException("secret db password leaked"));
    Assert.Equal(expected["internal"]!["status"]!.GetValue<int>(), intCtx.Response.StatusCode);
    var intBody = JsonNode.Parse(await ReadResponseAsync(intCtx))!.AsObject();
    Assert.Equal(expected["internal"]!["body"]!["error"]!.GetValue<string>(), intBody["error"]!.GetValue<string>());

    var devCtx = MakeContext("GET", "/health");
    DefaultServer.ApplySecurityHeaders(devCtx.Response, production: false);
    Assert.Equal(expected["devHeaders"]!["x-content-type-options"]!.GetValue<string>(), devCtx.Response.Headers["X-Content-Type-Options"].ToString());
    Assert.Equal(expected["devHeaders"]!["x-frame-options"]!.GetValue<string>(), devCtx.Response.Headers["X-Frame-Options"].ToString());
    Assert.False(devCtx.Response.Headers.ContainsKey("Strict-Transport-Security"));

    var prodCtx = MakeContext("GET", "/health");
    DefaultServer.ApplySecurityHeaders(prodCtx.Response, production: true);
    Assert.Equal(expected["prodHeaders"]!["strict-transport-security"]!.GetValue<string>(), prodCtx.Response.Headers["Strict-Transport-Security"].ToString());

    var hookCalls = 0;
    DefaultServer.RegisterServerCreatedHook(_ => { hookCalls++; return Task.CompletedTask; });
    await DefaultServer.RunServerCreatedHooksAsync(new object());
    await DefaultServer.RunServerCreatedHooksAsync(new object());
    Assert.Equal(1, hookCalls);
  }

  [Fact]
  public async Task ServerDefaultHonoMatchesPublishedContract()
  {
    var expected = await Published.RunJson("server-bundles.mjs", "{\"mode\":\"server-default-hono\"}");
    var emptyBonds = new Bonds([]);
    var app = WebApplication.CreateBuilder().Build();
    var ex = await Assert.ThrowsAsync<InvalidOperationException>(() =>
      DefaultServer.ConfigureAsync(app, new DefaultServerOptions(MiddlewareFlavor.Hono, emptyBonds)));
    Assert.Equal(expected["missingBondsError"]!.GetValue<string>(), ex.Message);

    var bonds = new Bonds([]);
    var app2 = WebApplication.CreateBuilder().Build();
    var lifecycle = await DefaultServer.ConfigureAsync(app2, new DefaultServerOptions(
      MiddlewareFlavor.Hono,
      bonds,
      Setup: () =>
      {
        DefaultBonds.Setup(new DefaultBondsOptions(
          MiddlewareFlavor.Hono,
          bonds,
          Env(new() { ["JWT_HMAC_SECRET"] = "0123456789abcdef0123456789abcdef" })));
        return Task.CompletedTask;
      },
      Production: true));
    Assert.Null(lifecycle);

    var secCtx = MakeContext("GET", "/health");
    DefaultServer.ApplySecurityHeaders(secCtx.Response, production: true);
    Assert.Equal(expected["devHeaders"]!["nosniff"]!.GetValue<string>(), secCtx.Response.Headers["X-Content-Type-Options"].ToString());
    Assert.Equal(expected["devHeaders"]!["csp"]!.GetValue<string>(), secCtx.Response.Headers["Content-Security-Policy"].ToString());
    Assert.Equal(expected["prodHsts"]!.GetValue<string>(), secCtx.Response.Headers["Strict-Transport-Security"].ToString());
  }

  static async Task AssertBodyParserWorkspaceContract(MiddlewareFlavor flavor, string mode)
  {
    var expected = await Published.RunJson("fastify-nestjs-workspace.mjs", $"{{\"mode\":\"{mode}\"}}");
    var parser = new BodyParser(flavor);

    var jsonCtx = MakeContext("POST", "/api/x", "application/json", "{\"a\":1}");
    await parser.Default()(jsonCtx, _ => Task.CompletedTask);
    Assert.Equal(expected["jsonOk"]!["body"]!["a"]!.GetValue<int>(), BodyParser.Body(jsonCtx)!["a"]!.GetValue<int>());
    Assert.Equal(expected["jsonOk"]!["rawBody"]!.GetValue<string>(), BodyParser.RawBody(jsonCtx));

    var formCtx = MakeContext("POST", "/api/x", "application/x-www-form-urlencoded", "name=ada&count=3");
    await parser.Default()(formCtx, _ => Task.CompletedTask);
    Assert.Equal(expected["formOk"]!["body"]!["name"]!.GetValue<string>(), BodyParser.Body(formCtx)!["name"]!.GetValue<string>());
    Assert.Equal(expected["formOk"]!["body"]!["count"]!.GetValue<int>(), BodyParser.Body(formCtx)!["count"]!.GetValue<int>());

    var mpCtx = MakeContext("POST", "/api/upload", "multipart/form-data; boundary=x", "--x--");
    await parser.Default()(mpCtx, _ => Task.CompletedTask);
    Assert.Equal(0, mpCtx.Request.Body.Position);

    var nonStrictCtx = MakeContext("POST", "/api/x", "application/json", "\"hello\"");
    await parser.Create(new JsonObject { ["strict"] = false })(nonStrictCtx, _ => Task.CompletedTask);
    Assert.Equal(expected["nonStrictPrimitive"]!["body"]!.GetValue<string>(), BodyParser.Body(nonStrictCtx)!.GetValue<string>());

    var strictCtx = MakeContext("POST", "/api/x", "application/json", "\"hello\"");
    var strictErr = await Assert.ThrowsAsync<BodyParserError>(() => parser.Create(new JsonObject { ["strict"] = true })(strictCtx, _ => Task.CompletedTask));
    Assert.Equal(expected["strictPrimitive"]!["error"]!["statusCode"]!.GetValue<int>(), strictErr.StatusCode);

    var bigCtx = MakeContext("POST", "/api/x", "application/json", "{\"long\":\"value\"}");
    var bigErr = await Assert.ThrowsAsync<BodyParserError>(() => parser.Create(new JsonObject { ["limit"] = "5b" })(bigCtx, _ => Task.CompletedTask));
    Assert.Equal(expected["tooLarge"]!["error"]!["statusCode"]!.GetValue<int>(), bigErr.StatusCode);
    Assert.Equal(expected["tooLarge"]!["error"]!["errorKey"]!.GetValue<string>(), bigErr.ErrorKey);

    var rawCtx = MakeContext("POST", "/webhook", "application/octet-stream", "webhook-bytes");
    await parser.CreateRaw("64b", ["application/octet-stream"])(rawCtx, _ => Task.CompletedTask);
    Assert.Equal(expected["rawOk"]!["rawBody"]!.GetValue<string>(), BodyParser.RawBody(rawCtx));
    Assert.Equal("webhook-bytes", Encoding.UTF8.GetString(BodyParser.RawBytes(rawCtx)!));

    var rawBigCtx = MakeContext("POST", "/webhook", "application/octet-stream", "toolong");
    var rawBigErr = await Assert.ThrowsAsync<BodyParserError>(() => parser.CreateRaw("4b", ["application/octet-stream"])(rawBigCtx, _ => Task.CompletedTask));
    Assert.Equal(expected["rawTooLarge"]!["error"]!["statusCode"]!.GetValue<int>(), rawBigErr.StatusCode);
  }

  [Fact]
  public Task BodyParserFastifyMatchesWorkspaceContract() =>
    AssertBodyParserWorkspaceContract(MiddlewareFlavor.Fastify, "body-fastify");

  [Fact]
  public Task BodyParserNestJsMatchesWorkspaceContract() =>
    AssertBodyParserWorkspaceContract(MiddlewareFlavor.NestJs, "body-nestjs");

  static async Task AssertCookieParserWorkspaceContract(MiddlewareFlavor flavor, string mode)
  {
    var expected = await Published.RunJson("fastify-nestjs-workspace.mjs", $"{{\"mode\":\"{mode}\"}}");
    var parser = new CookieParser(flavor);

    var ex = Assert.Throws<ArgumentException>(() => parser.Create([""]));
    Assert.Equal(expected["emptySecretErr"]!.GetValue<string>(), ex.Message);

    var signed = CookieParser.SignCookie("user-1", "secret-a");
    Assert.Equal(expected["signed"]!.GetValue<string>(), signed);

    var ctx = MakeContext("GET", "/");
    ctx.Request.Headers.Cookie = $"plain=hi; obj=j%3A%7B%22n%22%3A2%7D; sess={Uri.EscapeDataString(signed)}; bad=s%3Atampered.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    await parser.Create(["secret-a"])(ctx, _ => Task.CompletedTask);
    var parsed = CookieParser.Get(ctx)!;
    Assert.Equal(expected["cookies"]!["plain"]!.GetValue<string>(), parsed.Cookies["plain"]!.GetValue<string>());
    Assert.Equal(expected["cookies"]!["obj"]!["n"]!.GetValue<int>(), parsed.Cookies["obj"]!["n"]!.GetValue<int>());
    Assert.Equal(expected["signedCookies"]!["sess"]!.GetValue<string>(), parsed.SignedCookies["sess"]!.GetValue<string>());
    Assert.False(parsed.SignedCookies["bad"]!.GetValue<bool>());

    var serialized = parser.SerializeCookie("sid", "val", new JsonObject { ["httpOnly"] = true, ["secure"] = true, ["sameSite"] = "lax", ["signed"] = true }, "secret-a");
    Assert.Equal(expected["serialized"]!.GetValue<string>(), serialized);
  }

  [Fact]
  public Task CookieParserFastifyMatchesWorkspaceContract() =>
    AssertCookieParserWorkspaceContract(MiddlewareFlavor.Fastify, "cookie-fastify");

  [Fact]
  public Task CookieParserNestJsMatchesWorkspaceContract() =>
    AssertCookieParserWorkspaceContract(MiddlewareFlavor.NestJs, "cookie-nestjs");

  static async Task AssertCorsWorkspaceContract(MiddlewareFlavor flavor, string mode)
  {
    var expected = await Published.RunJson("fastify-nestjs-workspace.mjs", $"{{\"mode\":\"{mode}\"}}");
    var cors = new CorsMiddleware(flavor, Env([]));

    var ex = Assert.Throws<ArgumentException>(() => cors.Create(new JsonObject { ["origin"] = "*", ["credentials"] = true }));
    Assert.Equal(expected["wildcardCredsErr"]!.GetValue<string>(), ex.Message);

    var mw = cors.Create(new JsonObject
    {
      ["origin"] = new JsonArray("https://app.example.com"),
      ["credentials"] = true,
      ["exposedHeaders"] = new JsonArray("X-Total"),
    });
    var ctx = MakeContext("OPTIONS", "/api/ping");
    ctx.Request.Headers.Origin = "https://app.example.com";
    ctx.Request.Headers.AccessControlRequestMethod = "POST";
    await mw(ctx, _ => Task.CompletedTask);
    Assert.Equal(expected["preflightStatus"]!.GetValue<int>(), ctx.Response.StatusCode);
    Assert.Equal(expected["allowOrigin"]!.GetValue<string>(), ctx.Response.Headers.AccessControlAllowOrigin.ToString());
    Assert.Equal(expected["allowCredentials"]!.GetValue<string>(), ctx.Response.Headers.AccessControlAllowCredentials.ToString());
    Assert.Equal(expected["exposeHeaders"]!.GetValue<string>(), ctx.Response.Headers.AccessControlExposeHeaders.ToString());
  }

  [Fact]
  public Task CorsFastifyMatchesWorkspaceContract() =>
    AssertCorsWorkspaceContract(MiddlewareFlavor.Fastify, "cors-fastify");

  [Fact]
  public Task CorsNestJsMatchesWorkspaceContract() =>
    AssertCorsWorkspaceContract(MiddlewareFlavor.NestJs, "cors-nestjs");

  static async Task AssertBondsWorkspaceContract(MiddlewareFlavor flavor, string mode)
  {
    var expected = await Published.RunJson("fastify-nestjs-workspace.mjs", $"{{\"mode\":\"{mode}\"}}");
    var bonds = new Bonds([]);

    var exDb = Assert.Throws<InvalidOperationException>(() =>
      DefaultBonds.Setup(new DefaultBondsOptions(
        flavor, bonds, Env(new() { ["JWT_HMAC_SECRET"] = "0123456789abcdef0123456789abcdef" }), Pool: new DummyPool())));
    Assert.Equal(expected["errors"]!["mismatchedDb"]!.GetValue<string>(), exDb.Message);

    var exSecret = Assert.Throws<InvalidOperationException>(() =>
      DefaultBonds.Setup(new DefaultBondsOptions(flavor, bonds, Env([]))));
    Assert.Equal(expected["errors"]!["missingSecret"]!.GetValue<string>(), exSecret.Message);

    DefaultBonds.Setup(new DefaultBondsOptions(
      flavor, bonds, Env(new() { ["JWT_HMAC_SECRET"] = "0123456789abcdef0123456789abcdef", ["APP_ORIGIN"] = "https://app.example.com" })));
    Assert.Equal(expected["bonded"]!["config"]!.GetValue<bool>(), bonds.IsBonded("config"));
    Assert.Equal(expected["bonded"]!["password"]!.GetValue<bool>(), bonds.IsBonded("password"));
    Assert.Equal(expected["bonded"]!["email"]!.GetValue<bool>(), bonds.IsBonded("email"));
    Assert.Equal(expected["bonded"]!["bodyParser"]!.GetValue<bool>(), bonds.IsBonded("middleware:body-parser"));
    Assert.True(bonds.IsBonded("middleware:body-parser:upload-factory"));
    Assert.Equal(expected["bonded"]!["cookieParser"]!.GetValue<bool>(), bonds.IsBonded("middleware:cookie-parser"));
    Assert.Equal(expected["bonded"]!["cors"]!.GetValue<bool>(), bonds.IsBonded("middleware:cors"));
  }

  [Fact]
  public Task BondsDefaultFastifyMatchesWorkspaceContract() =>
    AssertBondsWorkspaceContract(MiddlewareFlavor.Fastify, "bonds-fastify");

  [Fact]
  public Task BondsDefaultNestJsMatchesWorkspaceContract() =>
    AssertBondsWorkspaceContract(MiddlewareFlavor.NestJs, "bonds-nestjs");

  static async Task AssertServerWorkspaceContract(MiddlewareFlavor flavor, string mode)
  {
    var expected = await Published.RunJson("fastify-nestjs-workspace.mjs", $"{{\"mode\":\"{mode}\"}}");

    var tagged = DefaultServer.ClassifyTaggedError(new MoleculeTaggedException(503, "config.notConfigured", "Set key"));
    Assert.Equal(expected["tagged"]!["statusCode"]!.GetValue<int>(), tagged!.StatusCode);
    Assert.Equal(expected["tagged"]!["errorKey"]!.GetValue<string>(), tagged.ErrorKey);
    Assert.Null(DefaultServer.ClassifyTaggedError(new JsonObject { ["statusCode"] = 500, ["message"] = "boom" }));
    Assert.Equal(expected["parseErr"]!["statusCode"]!.GetValue<int>(), DefaultServer.ClassifyTaggedError(new JsonObject { ["type"] = "entity.parse.failed" })!.StatusCode);
    if (expected["fastifyTooLarge"] != null)
      Assert.Equal(expected["fastifyTooLarge"]!["statusCode"]!.GetValue<int>(), DefaultServer.ClassifyTaggedError(new JsonObject { ["code"] = "FST_ERR_CTP_BODY_TOO_LARGE" })!.StatusCode);

    var unauthCtx = MakeContext("GET", "/api/me");
    unauthCtx.Response.Headers["Authorization"] = "Bearer leak";
    await DefaultServer.WriteSanitizedErrorAsync(unauthCtx, "Unauthorized");
    Assert.Equal(expected["unauth"]!["status"]!.GetValue<int>(), unauthCtx.Response.StatusCode);
    Assert.Equal(expected["unauth"]!["body"]!.GetValue<string>(), await ReadResponseAsync(unauthCtx));
    Assert.False(unauthCtx.Response.Headers.ContainsKey("Authorization"));

    var intCtx = MakeContext("GET", "/api/fail");
    intCtx.Response.Headers["Authorization"] = "Bearer leak";
    intCtx.Response.Headers["Set-Cookie"] = "s=1";
    await DefaultServer.WriteSanitizedErrorAsync(intCtx, new InvalidOperationException("sensitive stack detail"));
    Assert.Equal(expected["internal"]!["status"]!.GetValue<int>(), intCtx.Response.StatusCode);
    Assert.False(intCtx.Response.Headers.ContainsKey("Authorization"));
    Assert.False(intCtx.Response.Headers.ContainsKey("Set-Cookie"));
    var body = JsonNode.Parse(await ReadResponseAsync(intCtx))!.AsObject();
    Assert.Equal("Internal Server Error", body["error"]!.GetValue<string>());

    var emptyBonds = new Bonds([]);
    var app = WebApplication.CreateBuilder().Build();
    await Assert.ThrowsAsync<InvalidOperationException>(() =>
      DefaultServer.ConfigureAsync(app, new DefaultServerOptions(flavor, emptyBonds)));
  }

  [Fact]
  public Task ServerDefaultFastifyMatchesWorkspaceContract() =>
    AssertServerWorkspaceContract(MiddlewareFlavor.Fastify, "server-fastify");

  [Fact]
  public Task ServerDefaultNestJsMatchesWorkspaceContract() =>
    AssertServerWorkspaceContract(MiddlewareFlavor.NestJs, "server-nestjs");
}
