using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Logging;
using Molecule.Core;

namespace Molecule.Tests;

public class PushSecretsVendorTests
{
  private sealed record RecordedHttp(
    string Method,
    string RawTarget,
    string? Authorization,
    string? AppId,
    string Body);

  private sealed record RecordedWebPush(
    string Path,
    string? Authorization,
    string? Ttl,
    string? Urgency,
    string? Topic,
    string? ContentEncoding,
    string? ContentType,
    byte[] Body);

  private static JsonElement Elem(object value) =>
    JsonSerializer.SerializeToElement(value, new JsonSerializerOptions(JsonSerializerDefaults.Web));

  private static void AssertJsonEqual(JsonNode? expected, JsonNode? actual, string label) =>
    Assert.True(JsonNode.DeepEquals(expected, actual), $"{label}:\nexpected: {expected?.ToJsonString()}\nactual:   {actual?.ToJsonString()}");

  private static async Task<JsonObject> CaptureAsync<T>(Func<Task<T>> action)
  {
    try
    {
      var value = await action();
      var node = value switch
      {
        null => null,
        JsonElement el => JsonNode.Parse(el.GetRawText()),
        JsonNode n => n.DeepClone(),
        _ => JsonSerializer.SerializeToNode(value, new JsonSerializerOptions(JsonSerializerDefaults.Web))
      };
      return new JsonObject { ["value"] = node };
    }
    catch (Exception ex)
    {
      return CaptureError(ex);
    }
  }

  private static async Task<JsonObject> CaptureVoidAsync(Func<Task> action)
  {
    try
    {
      await action();
      return new JsonObject();
    }
    catch (Exception ex)
    {
      return CaptureError(ex);
    }
  }

  private static JsonObject CaptureSync<T>(Func<T> action)
  {
    try
    {
      var value = action();
      return new JsonObject { ["value"] = JsonSerializer.SerializeToNode(value, new JsonSerializerOptions(JsonSerializerDefaults.Web)) };
    }
    catch (Exception ex)
    {
      return CaptureError(ex);
    }
  }

  private static JsonObject CaptureError(Exception ex)
  {
    var obj = new JsonObject { ["error"] = ex.Message };
    switch (ex)
    {
      case FcmPushError fcm:
        obj["status"] = fcm.StatusCode;
        if (fcm.FcmErrorCode != null) obj["fcmErrorCode"] = fcm.FcmErrorCode;
        obj["body"] = fcm.Body;
        break;
      case MoleculeServiceError ms:
        obj["status"] = ms.Status;
        if (ms.ErrorKey != null) obj["errorKey"] = ms.ErrorKey;
        break;
      case PushServiceError ps:
        obj["status"] = ps.StatusCode;
        obj["body"] = ps.Body;
        break;
      case WebPushError wp:
        obj["status"] = wp.StatusCode;
        obj["body"] = wp.Body;
        obj["endpoint"] = wp.Endpoint;
        break;
    }
    return obj;
  }

  private static void CompareOutcome(JsonObject expected, JsonObject actual, string label)
  {
    if (expected.ContainsKey("error"))
    {
      Assert.True(actual.ContainsKey("error"), $"{label}: expected error '{expected["error"]}', got {actual.ToJsonString()}");
      Assert.Equal(expected["error"]!.GetValue<string>(), actual["error"]!.GetValue<string>());
      if (expected.ContainsKey("status"))
        Assert.Equal(expected["status"]!.GetValue<int>(), actual["status"]?.GetValue<int>());
      if (expected.ContainsKey("errorKey"))
        Assert.Equal(expected["errorKey"]!.GetValue<string>(), actual["errorKey"]?.GetValue<string>());
      if (expected.ContainsKey("fcmErrorCode"))
        Assert.Equal(expected["fcmErrorCode"]!.GetValue<string>(), actual["fcmErrorCode"]?.GetValue<string>());
      if (expected.ContainsKey("body"))
        Assert.Equal(expected["body"]!.GetValue<string>(), actual["body"]?.GetValue<string>());
      if (expected.ContainsKey("endpoint"))
        Assert.Equal(expected["endpoint"]!.GetValue<string>(), actual["endpoint"]?.GetValue<string>());
      return;
    }
    Assert.False(actual.ContainsKey("error"), $"{label}: unexpected error '{actual["error"]}'");
    AssertJsonEqual(expected["value"], actual["value"], label);
  }

  private static void AssertSecretsMatch(string packageName, JsonArray expectedDefs)
  {
    var secrets = new Secrets(new Bonds([]), new InstalledBonds([packageName]));
    foreach (var node in expectedDefs)
    {
      var def = node!.AsObject();
      var actual = secrets.GetSecretDefinition(def["key"]!.GetValue<string>());
      Assert.NotNull(actual);
      Assert.Equal(def["description"]!.GetValue<string>(), actual!.Description);
      Assert.Equal(def["required"]!.GetValue<bool>(), actual.Required);
      Assert.Equal(def["helpUrl"]?.GetValue<string>(), actual.HelpUrl);
      Assert.Equal(def["example"]?.GetValue<string>(), actual.Example);
      Assert.Equal(def["default"]?.GetValue<string>(), actual.Default);
    }
  }

  private static byte[] Base64UrlDecode(string value)
  {
    var padded = value.Replace('-', '+').Replace('_', '/');
    var mod = padded.Length % 4;
    if (mod == 2) padded += "==";
    else if (mod == 3) padded += "=";
    return Convert.FromBase64String(padded);
  }

  private static void VerifyVapidJwtAndDecrypt(
    RecordedWebPush req,
    string expectedAudience,
    string expectedSubject,
    string vapidPub,
    string subPriv,
    string subPub,
    string subAuth,
    string expectedPayloadJson)
  {
    Assert.Equal("aes128gcm", req.ContentEncoding);
    Assert.Equal("application/octet-stream", req.ContentType);
    Assert.NotNull(req.Authorization);
    Assert.StartsWith("vapid t=", req.Authorization!, StringComparison.Ordinal);
    var suffix = $", k={vapidPub}";
    Assert.EndsWith(suffix, req.Authorization!, StringComparison.Ordinal);
    var jwt = req.Authorization!["vapid t=".Length..^suffix.Length];
    var parts = jwt.Split('.');
    Assert.Equal(3, parts.Length);

    var header = JsonNode.Parse(Encoding.UTF8.GetString(Base64UrlDecode(parts[0])))!.AsObject();
    Assert.Equal("JWT", header["typ"]!.GetValue<string>());
    Assert.Equal("ES256", header["alg"]!.GetValue<string>());

    var claims = JsonNode.Parse(Encoding.UTF8.GetString(Base64UrlDecode(parts[1])))!.AsObject();
    Assert.Equal(expectedAudience, claims["aud"]!.GetValue<string>());
    Assert.Equal(expectedSubject, claims["sub"]!.GetValue<string>());
    Assert.True(claims["exp"]!.GetValue<long>() > DateTimeOffset.UtcNow.ToUnixTimeSeconds());

    var pubBytes = Base64UrlDecode(vapidPub);
    using var ecdsa = ECDsa.Create(new ECParameters
    {
      Curve = ECCurve.NamedCurves.nistP256,
      Q = new ECPoint { X = pubBytes[1..33], Y = pubBytes[33..65] }
    });
    var sig = Base64UrlDecode(parts[2]);
    Assert.True(ecdsa.VerifyData(
      Encoding.UTF8.GetBytes($"{parts[0]}.{parts[1]}"),
      sig,
      HashAlgorithmName.SHA256,
      DSASignatureFormat.IeeeP1363FixedFieldConcatenation));

    var decrypted = Encoding.UTF8.GetString(WebPushProvider.DecryptAes128Gcm(subPriv, subPub, subAuth, req.Body));
    AssertJsonEqual(JsonNode.Parse(expectedPayloadJson), JsonNode.Parse(decrypted), "decrypted webpush payload");
  }

  [Fact]
  public async Task PublishedPushSecretsVendors()
  {
    // Ephemeral RSA key for FCM service account JWT
    using var fcmRsa = RSA.Create(2048);
    var fcmKeyPem = fcmRsa.ExportPkcs8PrivateKeyPem();

    // Ephemeral self-signed TLS cert for local HTTPS WebPush server
    using var tlsRsa = RSA.Create(2048);
    var tlsReq = new CertificateRequest("CN=127.0.0.1, O=MoleculeTest", tlsRsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
    var sanBuilder = new SubjectAlternativeNameBuilder();
    sanBuilder.AddIpAddress(IPAddress.Loopback);
    sanBuilder.AddDnsName("localhost");
    tlsReq.CertificateExtensions.Add(sanBuilder.Build());
    tlsReq.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, false, 0, true));
    using var tlsCert = tlsReq.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(30));
    var caPem = tlsCert.ExportCertificatePem();

    // Generate VAPID + browser subscriber keys
    using var dummyHttp = new HttpClient();
    var keyHelper = new WebPushProvider(dummyHttp);
    var vapidPair = keyHelper.GenerateVapidKeys();
    var vapidPub = vapidPair.GetProperty("publicKey").GetString()!;
    var vapidPriv = vapidPair.GetProperty("privateKey").GetString()!;
    var subPair = keyHelper.GenerateVapidKeys();
    var subPub = subPair.GetProperty("publicKey").GetString()!;
    var subPriv = subPair.GetProperty("privateKey").GetString()!;
    var subAuth = Convert.ToBase64String(RandomNumberGenerator.GetBytes(16)).Replace('+', '-').Replace('/', '_').TrimEnd('=');

    // HTTP mock server for Vault, FCM, Molecule Push
    var recorded = new ConcurrentQueue<RecordedHttp>();
    int flakyCalls = 0;
    int fcmTokenCalls = 0;
    int mpushVapidCalls = 0;

    var httpBuilder = WebApplication.CreateSlimBuilder();
    httpBuilder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    httpBuilder.Logging.ClearProviders();
    await using var httpServer = httpBuilder.Build();

    httpServer.Run(async ctx =>
    {
      var rawTarget = ctx.Features.Get<IHttpRequestFeature>()!.RawTarget;
      var path = rawTarget.Split('?')[0];
      var auth = ctx.Request.Headers.Authorization.FirstOrDefault();
      var appId = ctx.Request.Headers["X-Molecule-App-Id"].FirstOrDefault();
      using var reader = new StreamReader(ctx.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync();
      recorded.Enqueue(new RecordedHttp(ctx.Request.Method, rawTarget, auth, appId, body));

      if (path == "/vault/secrets" && ctx.Request.Method == "GET")
      {
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync("""{"DB_URL":"postgres://vault/db","API_KEY":"sk_vault","SYNCED_SECRET":"synced-123"}""");
      }
      else if (path.StartsWith("/vault/secrets/", StringComparison.Ordinal) && ctx.Request.Method is "PUT" or "DELETE")
      {
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync("""{"ok":true}""");
      }
      else if (path == "/vault-flaky/secrets")
      {
        if (Interlocked.Increment(ref flakyCalls) == 1)
        {
          ctx.Response.StatusCode = 200;
          ctx.Response.ContentType = "application/json";
          await ctx.Response.WriteAsync("""{"FLAKY_KEY":"cached-stale-val"}""");
        }
        else
        {
          ctx.Response.StatusCode = 500;
          await ctx.Response.WriteAsync("boom");
        }
      }
      else if (path == "/vault-500/secrets")
      {
        ctx.Response.StatusCode = 500;
        await ctx.Response.WriteAsync("down");
      }
      else if (path == "/vault-401/secrets")
      {
        ctx.Response.StatusCode = 401;
        await ctx.Response.WriteAsync("unauthorized");
      }
      else if (path == "/fcm-token")
      {
        var n = Interlocked.Increment(ref fcmTokenCalls);
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync(JsonSerializer.Serialize(new { access_token = $"fcm-tok-{n}", expires_in = 3600 }));
      }
      else if (path == "/fcm/v1/projects/proj-1/messages:send")
      {
        var doc = JsonNode.Parse(body)!.AsObject();
        var tok = doc["message"]!["token"]!.GetValue<string>();
        if (tok == "tok-unregistered")
        {
          ctx.Response.StatusCode = 404;
          ctx.Response.ContentType = "application/json";
          await ctx.Response.WriteAsync("""{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND","details":[{"@type":"type.googleapis.com/google.firebase.fcm.v1.FcmError","errorCode":"UNREGISTERED"}]}}""");
        }
        else if (tok == "tok-401")
        {
          ctx.Response.StatusCode = 401;
          ctx.Response.ContentType = "application/json";
          await ctx.Response.WriteAsync("""{"error":{"code":401,"message":"Invalid credentials","status":"UNAUTHENTICATED"}}""");
        }
        else
        {
          ctx.Response.StatusCode = 200;
          ctx.Response.ContentType = "application/json";
          await ctx.Response.WriteAsync("""{"name":"projects/proj-1/messages/msg-1"}""");
        }
      }
      else if (path == "/mpush/push/vapid-key")
      {
        Interlocked.Increment(ref mpushVapidCalls);
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync(JsonSerializer.Serialize(new { publicKey = vapidPub }));
      }
      else if (path == "/mpush/push/send")
      {
        var doc = JsonNode.Parse(body)!.AsObject();
        var ep = doc["subscription"]!["endpoint"]!.GetValue<string>();
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "application/json";
        if (ep.EndsWith("/gone", StringComparison.Ordinal))
          await ctx.Response.WriteAsync("""{"statusCode":410,"headers":{},"body":"Gone"}""");
        else
          await ctx.Response.WriteAsync("""{"statusCode":201,"headers":{"location":"https://push.example.com/m/1"},"body":""}""");
      }
      else if (path == "/mpush-402/push/send")
      {
        ctx.Response.StatusCode = 402;
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync("""{"error":"Allowance exceeded","errorKey":"broker.error.budgetExceeded"}""");
      }
      else if (path == "/mpush-html/push/send")
      {
        ctx.Response.StatusCode = 502;
        ctx.Response.ContentType = "text/html";
        await ctx.Response.WriteAsync("<html>Bad Gateway</html>");
      }
      else
      {
        ctx.Response.StatusCode = 404;
      }
    });
    await httpServer.StartAsync();
    var baseUrl = httpServer.Urls.Single();

    // HTTPS mock server for WebPush
    var recordedWebPush = new ConcurrentQueue<RecordedWebPush>();
    var httpsBuilder = WebApplication.CreateSlimBuilder();
    httpsBuilder.WebHost.ConfigureKestrel(kestrel =>
    {
      kestrel.AddServerHeader = false;
      kestrel.Listen(IPAddress.Loopback, 0, opts => opts.UseHttps(tlsCert));
    });
    httpsBuilder.Logging.ClearProviders();
    await using var httpsServer = httpsBuilder.Build();
    httpsServer.Run(async ctx =>
    {
      var path = ctx.Request.Path.Value ?? "";
      using var ms = new MemoryStream();
      await ctx.Request.Body.CopyToAsync(ms);
      recordedWebPush.Enqueue(new RecordedWebPush(
        path,
        ctx.Request.Headers.Authorization.FirstOrDefault(),
        ctx.Request.Headers["TTL"].FirstOrDefault(),
        ctx.Request.Headers["Urgency"].FirstOrDefault(),
        ctx.Request.Headers["Topic"].FirstOrDefault(),
        ctx.Request.Headers.ContentEncoding.FirstOrDefault(),
        ctx.Request.ContentType,
        ms.ToArray()));

      if (path == "/webpush/ok")
      {
        ctx.Response.StatusCode = 201;
        await ctx.Response.WriteAsync("created");
      }
      else if (path == "/webpush/gone")
      {
        ctx.Response.StatusCode = 410;
        await ctx.Response.WriteAsync("expired");
      }
      else
      {
        ctx.Response.StatusCode = 404;
      }
    });
    await httpsServer.StartAsync();
    var httpsBaseUrl = httpsServer.Urls.Single();

    var publishedRaw = await Published.Run(
      "push-secrets-vendors.mjs",
      JsonSerializer.Serialize(new { baseUrl, httpsBaseUrl, caPem, fcmKeyPem, vapidPub, vapidPriv, subPub, subAuth }));
    var published = JsonNode.Parse(publishedRaw)!.AsObject();

    var jsWire = recorded.ToArray();
    var jsWebPushWire = recordedWebPush.ToArray();
    var jsFcmTokenCalls = fcmTokenCalls;
    var jsMpushVapidCalls = mpushVapidCalls;

    recorded.Clear();
    recordedWebPush.Clear();
    flakyCalls = 0;
    fcmTokenCalls = 0;
    mpushVapidCalls = 0;

    using var manualHandler = new HttpClientHandler { AllowAutoRedirect = false };
    using var httpClient = new HttpClient(manualHandler);
    using var tlsHandler = new HttpClientHandler
    {
      ServerCertificateCustomValidationCallback = (_, cert, _, _) => cert != null && cert.Thumbprint == tlsCert.Thumbprint
    };
    using var httpsClient = new HttpClient(tlsHandler);

    // =========================================================================
    // 1. @molecule/api-secrets-molecule
    // =========================================================================
    var secExp = published["secretsMolecule"]!.AsObject();
    var fakeEnv = new Dictionary<string, string?>
    {
      ["FALLBACK_KEY"] = "from-env",
      ["STALE_UNCACHED"] = "env-uncached"
    };
    var vaultOk = new MoleculeSecrets(
      httpClient,
      options: new MoleculeSecretsOptions("vt_test", "app-1", $"{baseUrl}/vault", 60000),
      env: k => fakeEnv.GetValueOrDefault(k),
      setEnv: (k, v) => fakeEnv[k] = v);
    var vaultShort = new MoleculeSecrets(
      httpClient,
      options: new MoleculeSecretsOptions("vt_test", "app-1", $"{baseUrl}/vault-flaky", 1, true),
      env: k => fakeEnv.GetValueOrDefault(k));
    var vaultNoStale = new MoleculeSecrets(
      httpClient,
      options: new MoleculeSecretsOptions("vt_test", "app-1", $"{baseUrl}/vault-500", 60000, false),
      env: k => fakeEnv.GetValueOrDefault(k));
    var vaultDenied = new MoleculeSecrets(
      httpClient,
      options: new MoleculeSecretsOptions("vt_bad", "app-1", $"{baseUrl}/vault-401"),
      env: k => fakeEnv.GetValueOrDefault(k));
    var vaultNoToken = new MoleculeSecrets(
      httpClient,
      options: new MoleculeSecretsOptions("", null, $"{baseUrl}/vault"),
      env: k => fakeEnv.GetValueOrDefault(k));

    Assert.Equal(secExp["name"]!.GetValue<string>(), vaultOk.Name);
    CompareOutcome(secExp["getOne"]!.AsObject(), await CaptureAsync(() => vaultOk.GetAsync("DB_URL")), "secrets.getOne");
    CompareOutcome(secExp["getOneCached"]!.AsObject(), await CaptureAsync(() => vaultOk.GetAsync("DB_URL")), "secrets.getOneCached");
    var getManyRes = await vaultOk.GetManyAsync(["DB_URL", "API_KEY", "MISSING_KEY"]);
    Assert.Equal("postgres://vault/db", getManyRes["DB_URL"]);
    Assert.Equal("sk_vault", getManyRes["API_KEY"]);
    Assert.Null(getManyRes["MISSING_KEY"]);
    Assert.Null(await vaultOk.GetAsync("MISSING_KEY"));
    CompareOutcome(secExp["setResult"]!.AsObject(), await CaptureVoidAsync(() => vaultOk.SetAsync("NEW_KEY", "v2")), "secrets.set");
    CompareOutcome(secExp["deleteResult"]!.AsObject(), await CaptureVoidAsync(() => vaultOk.DeleteAsync("NEW_KEY")), "secrets.delete");
    CompareOutcome(secExp["invalidKeyDot"]!.AsObject(), await CaptureVoidAsync(() => vaultOk.SetAsync("..", "bad")), "secrets.invalidKeyDot");
    Assert.Equal(secExp["availableOk"]!.GetValue<bool>(), await vaultOk.IsAvailable());
    Assert.Equal(secExp["availableNoToken"]!.GetValue<bool>(), await vaultNoToken.IsAvailable());

    CompareOutcome(secExp["flakyFirst"]!.AsObject(), await CaptureAsync(() => vaultShort.GetAsync("FLAKY_KEY")), "secrets.flakyFirst");
    await Task.Delay(15);
    var flakyStale = await vaultShort.GetManyAsync(["FLAKY_KEY", "STALE_UNCACHED"]);
    Assert.Equal(secExp["flakyStale"]!["value"]!["FLAKY_KEY"]!.GetValue<string>(), flakyStale["FLAKY_KEY"]);
    Assert.Equal(secExp["flakyStale"]!["value"]!["STALE_UNCACHED"]!.GetValue<string>(), flakyStale["STALE_UNCACHED"]);

    CompareOutcome(secExp["fallbackGet"]!.AsObject(), await CaptureAsync(() => vaultNoStale.GetAsync("FALLBACK_KEY")), "secrets.fallbackGet");
    CompareOutcome(secExp["deniedGet"]!.AsObject(), await CaptureAsync(() => vaultDenied.GetAsync("FALLBACK_KEY")), "secrets.deniedGet");

    fakeEnv.Remove("SYNCED_SECRET");
    await vaultOk.SyncToEnv(["SYNCED_SECRET"]);
    Assert.Equal(secExp["syncedVal"]!.GetValue<string>(), fakeEnv["SYNCED_SECRET"]);
    AssertSecretsMatch("@molecule/api-secrets-molecule", secExp["secrets"]!.AsArray());

    // =========================================================================
    // 2. @molecule/api-push-notifications-fcm
    // =========================================================================
    var fcmExp = published["fcm"]!.AsObject();
    const long fixedNow = 1700000000;
    var csJwt = FcmPushProvider.BuildServiceAccountJwt("svc@proj-1.iam.gserviceaccount.com", fcmKeyPem, $"{baseUrl}/fcm-token", fixedNow);
    Assert.Equal(fcmExp["fcmJwt"]!.GetValue<string>(), csJwt);

    var csMsgNormal = FcmPushProvider.BuildFcmMessage(
      "dev-tok-1",
      Elem(new
      {
        title = "Order shipped",
        options = new
        {
          body = "Package #42 is out for delivery",
          image = "https://cdn.example.com/box.png",
          icon = "ic_box",
          tag = "order-42",
          badge = "3",
          data = new Dictionary<string, object> { ["orderId"] = 42, ["ok"] = true, ["str"] = "yes" }
        }
      }),
      Elem(new { ttl = 300, urgency = "high", topic = "orders" }),
      fixedNow);
    AssertJsonEqual(fcmExp["fcmMsgNormal"], csMsgNormal, "fcm.msgNormal");

    var csMsgSilent = FcmPushProvider.BuildFcmMessage(
      "dev-tok-2",
      Elem(new { title = "Ignored", options = new { silent = true, data = new Dictionary<string, object> { ["sync"] = "1" } } }),
      Elem(new { ttl = 60, urgency = "low" }),
      fixedNow);
    AssertJsonEqual(fcmExp["fcmMsgSilent"], csMsgSilent, "fcm.msgSilent");

    var fcm = new FcmPushProvider(
      httpClient,
      initialConfig: new FcmConfig(
        ProjectId: "proj-1",
        ClientEmail: "svc@proj-1.iam.gserviceaccount.com",
        PrivateKey: fcmKeyPem,
        TokenUri: $"{baseUrl}/fcm-token",
        EndpointBaseUrl: $"{baseUrl}/fcm"));
    Assert.Equal(fcmExp["platform"]!.GetValue<string>(), fcm.Platform);

    var fcmS1 = await fcm.Send("tok-ok", Elem(new { title = "Hello FCM", options = new { body = "World" } }), Elem(new { urgency = "normal", ttl = 120 }));
    Assert.Equal(fcmExp["fcmSend1"]!["value"]!["statusCode"]!.GetValue<int>(), fcmS1.GetProperty("statusCode").GetInt32());
    Assert.Equal(fcmExp["fcmSend1"]!["value"]!["body"]!.GetValue<string>(), fcmS1.GetProperty("body").GetString());

    var fcmS2 = await fcm.Send("tok-ok", Elem(new { title = "Cached token" }));
    Assert.Equal(fcmExp["fcmSend2Cached"]!["value"]!["statusCode"]!.GetValue<int>(), fcmS2.GetProperty("statusCode").GetInt32());

    CompareOutcome(fcmExp["fcmSendGone"]!.AsObject(), await CaptureAsync(() => fcm.Send("tok-unregistered", Elem(new { title = "Gone device" }))), "fcm.sendGone");
    CompareOutcome(fcmExp["fcmSend401"]!.AsObject(), await CaptureAsync(() => fcm.Send("tok-401", Elem(new { title = "Unauthorized" }))), "fcm.send401");
    var fcmAfter = await fcm.Send("tok-ok", Elem(new { title = "After refresh" }));
    Assert.Equal(200, fcmAfter.GetProperty("statusCode").GetInt32());

    var fcmMany = await fcm.SendMany(["tok-ok", "tok-unregistered"], Elem(new { title = "Batch" }));
    Assert.Equal(2, fcmMany.Length);
    Assert.Equal(200, fcmMany[0].Result!.Value.GetProperty("statusCode").GetInt32());
    Assert.IsType<FcmPushError>(fcmMany[1].Error);
    Assert.Equal(410, ((FcmPushError)fcmMany[1].Error!).StatusCode);

    var fcmUnconf = new FcmPushProvider(httpClient, env: _ => null);
    CompareOutcome(fcmExp["fcmUnconfErr"]!.AsObject(), await CaptureAsync(() => fcmUnconf.Send("tok-x", Elem(new { title = "Fail" }))), "fcm.unconf");

    Assert.Equal(jsFcmTokenCalls, fcmTokenCalls);
    Assert.Equal(2, fcmTokenCalls);
    AssertSecretsMatch("@molecule/api-push-notifications-fcm", fcmExp["secrets"]!.AsArray());

    // =========================================================================
    // 3. @molecule/api-push-notifications-molecule
    // =========================================================================
    var mpExp = published["moleculePush"]!.AsObject();
    CompareOutcome(mpExp["mpushInvalidUrl"]!.AsObject(), CaptureSync(() => new MoleculePushProvider(httpClient, options: new("mk_1", "not-a-url"))), "mpush.invalidUrl");
    CompareOutcome(mpExp["mpushCleartextUrl"]!.AsObject(), CaptureSync(() => new MoleculePushProvider(httpClient, options: new("mk_1", "http://api.example.com/v1/services"))), "mpush.cleartextUrl");

    var mpush = new MoleculePushProvider(httpClient, options: new("mk_test_1", $"{baseUrl}/mpush"));
    var mpushNoKey = new MoleculePushProvider(httpClient, options: new("", $"{baseUrl}/mpush"));
    Assert.Equal(mpExp["name"]!.GetValue<string>(), mpush.Name);

    var validSubEl = Elem(new { endpoint = "https://push.example.com/sub/1", keys = new { p256dh = subPub, auth = subAuth } });
    var goneSubEl = Elem(new { endpoint = "https://push.example.com/sub/gone", keys = new { p256dh = subPub, auth = subAuth } });

    Assert.Null(mpush.GetPublicKey());
    var fetchedKeys = await Task.WhenAll(mpush.FetchPublicKey(), mpush.FetchPublicKey());
    Assert.Equal(vapidPub, fetchedKeys[0]);
    Assert.Equal(vapidPub, fetchedKeys[1]);
    Assert.Equal(vapidPub, mpush.GetPublicKey());
    Assert.Equal(jsMpushVapidCalls, mpushVapidCalls);
    Assert.Equal(1, mpushVapidCalls);

    CompareOutcome(mpExp["mpushGenErr"]!.AsObject(), CaptureSync(() => mpush.GenerateVapidKeys()), "mpush.genVapid");
    CompareOutcome(mpExp["mpushBadSub"]!.AsObject(), await CaptureAsync(() => mpush.Send(Elem(new { endpoint = "", keys = new { p256dh = subPub, auth = subAuth } }), Elem(new { title = "Hi" }))), "mpush.badSub");
    CompareOutcome(mpExp["mpushBadKeys"]!.AsObject(), await CaptureAsync(() => mpush.Send(Elem(new { endpoint = "https://a.test/s", keys = new { p256dh = "", auth = subAuth } }), Elem(new { title = "Hi" }))), "mpush.badKeys");
    CompareOutcome(mpExp["mpushHugePayload"]!.AsObject(), await CaptureAsync(() => mpush.Send(validSubEl, Elem(new { title = new string('x', 3100) }))), "mpush.hugePayload");
    CompareOutcome(mpExp["mpushNoKeyErr"]!.AsObject(), await CaptureAsync(() => mpushNoKey.Send(validSubEl, Elem(new { title = "Hi" }))), "mpush.noKey");
    CompareOutcome(mpExp["mpushSendOk"]!.AsObject(), await CaptureAsync(() => mpush.Send(validSubEl, Elem(new { title = "Hello Hosted", options = new { body = "Body" } }), Elem(new { ttl = 60, urgency = "high", topic = "t1" }))), "mpush.sendOk");
    CompareOutcome(mpExp["mpushSendGone"]!.AsObject(), await CaptureAsync(() => mpush.Send(goneSubEl, Elem(new { title = "Gone Sub" }))), "mpush.sendGone");

    var mpMany = await mpush.SendMany([validSubEl, goneSubEl], Elem(new { title = "Batch Hosted" }));
    Assert.Equal(2, mpMany.Length);
    Assert.Equal(201, mpMany[0].Result!.Value.GetProperty("statusCode").GetInt32());
    Assert.IsType<PushServiceError>(mpMany[1].Error);
    Assert.Equal(410, ((PushServiceError)mpMany[1].Error!).StatusCode);

    var mpush402 = new MoleculePushProvider(httpClient, options: new("mk_test_1", $"{baseUrl}/mpush-402"));
    CompareOutcome(mpExp["mpush402Err"]!.AsObject(), await CaptureAsync(() => mpush402.Send(validSubEl, Elem(new { title = "Quota" }))), "mpush.402");

    var mpushHtml = new MoleculePushProvider(httpClient, options: new("mk_test_1", $"{baseUrl}/mpush-html"));
    CompareOutcome(mpExp["mpushNonJsonErr"]!.AsObject(), await CaptureAsync(() => mpushHtml.Send(validSubEl, Elem(new { title = "Html" }))), "mpush.html");
    AssertSecretsMatch("@molecule/api-push-notifications-molecule", mpExp["secrets"]!.AsArray());

    // Verify exact wire call counts across vault + fcm + molecule-push
    var csWire = recorded.ToArray();
    Assert.Equal(jsWire.Length, csWire.Length);
    Assert.Equal(
      jsWire.Select(w => $"{w.Method} {w.RawTarget} {w.Authorization} {w.AppId}").OrderBy(x => x, StringComparer.Ordinal),
      csWire.Select(w => $"{w.Method} {w.RawTarget} {w.Authorization} {w.AppId}").OrderBy(x => x, StringComparer.Ordinal));

    // =========================================================================
    // 4. @molecule/api-push-notifications-web-push
    // =========================================================================
    var wpExp = published["webPush"]!.AsObject();
    var wpUnconf = new WebPushProvider(httpsClient, env: _ => null);
    var wpOkSub = Elem(new { endpoint = $"{httpsBaseUrl}/webpush/ok", keys = new { p256dh = subPub, auth = subAuth } });
    var wpGoneSub = Elem(new { endpoint = $"{httpsBaseUrl}/webpush/gone", keys = new { p256dh = subPub, auth = subAuth } });

    CompareOutcome(wpExp["wpUnconfErr"]!.AsObject(), await CaptureAsync(() => wpUnconf.Send(wpOkSub, Elem(new { title = "Fail" }))), "webpush.unconf");

    var wp = new WebPushProvider(httpsClient, env: _ => null);
    var csGen = wp.GenerateVapidKeys();
    Assert.Equal(wpExp["genPubLen"]!.GetValue<int>(), Base64UrlDecode(csGen.GetProperty("publicKey").GetString()!).Length);
    Assert.Equal(wpExp["genPrivLen"]!.GetValue<int>(), Base64UrlDecode(csGen.GetProperty("privateKey").GetString()!).Length);

    wp.Configure(Elem(new { email = "ops@example.com", publicKey = vapidPub, privateKey = vapidPriv }));
    Assert.Equal(wpExp["wpPubKey"]!.GetValue<string>(), wp.GetPublicKey());

    CompareOutcome(wpExp["wpNegTtl"]!.AsObject(), await CaptureAsync(() => wp.Send(wpOkSub, Elem(new { title = "Bad TTL" }), Elem(new { ttl = -1 }))), "webpush.negTtl");
    CompareOutcome(wpExp["wpBadUrg"]!.AsObject(), await CaptureAsync(() => wp.Send(wpOkSub, Elem(new { title = "Bad Urg" }), Elem(new { urgency = "urgent" }))), "webpush.badUrg");
    CompareOutcome(wpExp["wpBadTopic"]!.AsObject(), await CaptureAsync(() => wp.Send(wpOkSub, Elem(new { title = "Bad Topic" }), Elem(new { topic = "bad topic!" }))), "webpush.badTopic");
    CompareOutcome(wpExp["wpLongTopic"]!.AsObject(), await CaptureAsync(() => wp.Send(wpOkSub, Elem(new { title = "Long Topic" }), Elem(new { topic = new string('a', 33) }))), "webpush.longTopic");

    var wpResOk = await wp.Send(wpOkSub, Elem(new { title = "Hello WebPush", options = new { body = "Encrypted!" } }), Elem(new { ttl = 120, urgency = "high", topic = "news-1" }));
    Assert.Equal(wpExp["wpSendOk"]!["value"]!["statusCode"]!.GetValue<int>(), wpResOk.GetProperty("statusCode").GetInt32());
    Assert.Equal(wpExp["wpSendOk"]!["value"]!["body"]!.GetValue<string>(), wpResOk.GetProperty("body").GetString());

    CompareOutcome(wpExp["wpSendGone"]!.AsObject(), await CaptureAsync(() => wp.Send(wpGoneSub, Elem(new { title = "Gone" }))), "webpush.gone");

    var wpMany = await wp.SendMany([wpOkSub, wpGoneSub], Elem(new { title = "Batch WebPush" }));
    Assert.Equal(2, wpMany.Length);
    Assert.Equal(201, wpMany[0].Result!.Value.GetProperty("statusCode").GetInt32());
    Assert.IsType<WebPushError>(wpMany[1].Error);
    Assert.Equal(410, ((WebPushError)wpMany[1].Error!).StatusCode);

    // Cross-verify crypto (VAPID ES256 JWT + RFC 8291/8188 aes128gcm decryption) on BOTH JS and C# wire captures!
    var csWebPushWire = recordedWebPush.ToArray();
    Assert.Equal(jsWebPushWire.Length, csWebPushWire.Length);
    Assert.Equal(4, csWebPushWire.Length);

    var expectedHelloJson = """{"title":"Hello WebPush","options":{"body":"Encrypted!"}}""";
    var jsFirst = jsWebPushWire[0];
    var csFirst = csWebPushWire[0];
    Assert.Equal("120", jsFirst.Ttl);
    Assert.Equal("120", csFirst.Ttl);
    Assert.Equal("high", jsFirst.Urgency);
    Assert.Equal("high", csFirst.Urgency);
    Assert.Equal("news-1", jsFirst.Topic);
    Assert.Equal("news-1", csFirst.Topic);
    VerifyVapidJwtAndDecrypt(jsFirst, httpsBaseUrl, "mailto:ops@example.com", vapidPub, subPriv, subPub, subAuth, expectedHelloJson);
    VerifyVapidJwtAndDecrypt(csFirst, httpsBaseUrl, "mailto:ops@example.com", vapidPub, subPriv, subPub, subAuth, expectedHelloJson);

    AssertSecretsMatch("@molecule/api-push-notifications-web-push", wpExp["secrets"]!.AsArray());
  }
}
