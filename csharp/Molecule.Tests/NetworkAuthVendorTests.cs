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

public class NetworkAuthVendorTests
{
  private sealed record RecordedSupabase(string Method, string RawTarget, string? ApiKey, string? Authorization);
  private sealed record RecordedRelay(string? Authorization, JsonObject Envelope);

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
    var obj = new JsonObject
    {
      ["error"] = ex.Message,
      ["isRelayError"] = RelayError.IsRelayError(ex)
    };
    switch (ex)
    {
      case RelayError re:
        obj["kind"] = re.Kind;
        if (re.Status.HasValue) obj["status"] = re.Status.Value;
        obj["code"] = re.Code;
        break;
      case HttpFailure hf:
        if (hf.Response != null) obj["status"] = hf.Response.Status;
        if (hf.Code != null) obj["code"] = hf.Code;
        if (hf.IsTimeout) obj["isTimeout"] = true;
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
      if (expected.ContainsKey("kind"))
        Assert.Equal(expected["kind"]!.GetValue<string>(), actual["kind"]?.GetValue<string>());
      if (expected.ContainsKey("status"))
        Assert.Equal(expected["status"]!.GetValue<int>(), actual["status"]?.GetValue<int>());
      if (expected.ContainsKey("code"))
        Assert.Equal(expected["code"]!.GetValue<string>(), actual["code"]?.GetValue<string>());
      if (expected.ContainsKey("isRelayError"))
        Assert.Equal(expected["isRelayError"]!.GetValue<bool>(), actual["isRelayError"]?.GetValue<bool>());
      if (expected.ContainsKey("isTimeout"))
        Assert.Equal(expected["isTimeout"]!.GetValue<bool>(), actual["isTimeout"]?.GetValue<bool>());
      return;
    }
    Assert.False(actual.ContainsKey("error"), $"{label}: unexpected error '{actual["error"]}'");
    AssertJsonEqual(expected["value"], actual["value"], label);
  }

  private static void CompareProbe(JsonObject expected, JsonObject actual, string label, bool variableLatencyMessage = false)
  {
    var e = expected.DeepClone().AsObject();
    var a = actual.DeepClone().AsObject();

    Assert.True(DateTimeOffset.TryParse(a["checkedAt"]?.GetValue<string>(), out _), $"{label}: invalid checkedAt");
    e.Remove("checkedAt");
    a.Remove("checkedAt");

    if (e.ContainsKey("latencyMs"))
    {
      Assert.True(a["latencyMs"]!.GetValue<long>() >= 0, $"{label}: negative latencyMs");
      e.Remove("latencyMs");
      a.Remove("latencyMs");
    }

    if (variableLatencyMessage)
    {
      var msg = a["message"]?.GetValue<string>() ?? "";
      Assert.StartsWith("Responded in ", msg, StringComparison.Ordinal);
      Assert.Contains("ms (degraded threshold 10ms).", msg, StringComparison.Ordinal);
      e.Remove("message");
      a.Remove("message");
    }

    AssertJsonEqual(e, a, label);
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

  [Fact]
  public async Task PublishedNetworkAuthVendors()
  {
    // Ephemeral self-signed TLS cert for HTTPS uptime probe
    using var tlsRsa = RSA.Create(2048);
    var tlsReq = new CertificateRequest("CN=127.0.0.1, O=MoleculeTest", tlsRsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
    var sanBuilder = new SubjectAlternativeNameBuilder();
    sanBuilder.AddIpAddress(IPAddress.Loopback);
    sanBuilder.AddDnsName("localhost");
    tlsReq.CertificateExtensions.Add(sanBuilder.Build());
    tlsReq.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, false, 0, true));
    using var tlsCert = tlsReq.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(30).AddHours(12));
    var caPem = tlsCert.ExportCertificatePem();

    var recordedSupa = new ConcurrentQueue<RecordedSupabase>();
    var recordedRelay = new ConcurrentQueue<RecordedRelay>();
    int strictPrivateHits = 0;

    var httpBuilder = WebApplication.CreateSlimBuilder();
    httpBuilder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    httpBuilder.Logging.ClearProviders();
    await using var httpServer = httpBuilder.Build();

    string baseUrl = "";
    var hugePayload = new string('x', 1_500_000);

    httpServer.Run(async ctx =>
    {
      var rawTarget = ctx.Features.Get<IHttpRequestFeature>()!.RawTarget;
      var path = rawTarget.Split('?')[0];

      // 1. Supabase Auth routes
      if (path == "/supabase/auth/v1/user")
      {
        var apiKey = ctx.Request.Headers["apikey"].FirstOrDefault();
        var auth = ctx.Request.Headers.Authorization.FirstOrDefault();
        recordedSupa.Enqueue(new RecordedSupabase(ctx.Request.Method, rawTarget, apiKey, auth));

        if (auth == "Bearer valid-user-jwt")
        {
          ctx.Response.StatusCode = 200;
          ctx.Response.ContentType = "application/json";
          await ctx.Response.WriteAsync("""{"id":"user-123","email":"alice@example.com","aud":"authenticated"}""");
        }
        else if (auth == "Bearer no-email-jwt")
        {
          ctx.Response.StatusCode = 200;
          ctx.Response.ContentType = "application/json";
          await ctx.Response.WriteAsync("""{"id":"user-no-email","aud":"authenticated"}""");
        }
        else if (auth == "Bearer no-id-jwt")
        {
          ctx.Response.StatusCode = 200;
          ctx.Response.ContentType = "application/json";
          await ctx.Response.WriteAsync("""{"email":"orphan@example.com"}""");
        }
        else
        {
          ctx.Response.StatusCode = 401;
          ctx.Response.ContentType = "application/json";
          await ctx.Response.WriteAsync("""{"error":"invalid_jwt","message":"Invalid JWT"}""");
        }
        return;
      }

      // 2. Uptime routes
      if (path == "/up/ok")
      {
        var ua = ctx.Request.Headers.UserAgent.FirstOrDefault() ?? "";
        if (!ua.Contains("molecule-uptime-probe", StringComparison.Ordinal))
        {
          Interlocked.Increment(ref strictPrivateHits);
        }
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "application/json";
        if (ctx.Request.Method != "HEAD") await ctx.Response.WriteAsync("""{"ok":true}""");
        return;
      }
      if (path == "/up/503")
      {
        ctx.Response.StatusCode = 503;
        await ctx.Response.WriteAsync("overloaded");
        return;
      }
      if (path == "/up/redir-ok")
      {
        ctx.Response.StatusCode = 302;
        ctx.Response.Headers.Location = $"{baseUrl}/up/ok";
        return;
      }
      if (path == "/up/redir-303")
      {
        ctx.Response.StatusCode = 303;
        ctx.Response.Headers.Location = $"{baseUrl}/up/ok";
        return;
      }
      if (path == "/up/redir-loop")
      {
        ctx.Response.StatusCode = 302;
        ctx.Response.Headers.Location = "/up/redir-loop";
        return;
      }
      if (path == "/up/redir-ftp")
      {
        ctx.Response.StatusCode = 302;
        ctx.Response.Headers.Location = "ftp://evil.example/file";
        return;
      }
      if (path == "/up/redir-meta")
      {
        ctx.Response.StatusCode = 302;
        ctx.Response.Headers.Location = "http://169.254.169.254/latest/meta-data/";
        return;
      }
      if (path == "/up/slow")
      {
        await Task.Delay(80);
        ctx.Response.StatusCode = 200;
        await ctx.Response.WriteAsync("late");
        return;
      }
      if (path == "/up/huge")
      {
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "text/plain";
        await ctx.Response.WriteAsync(hugePayload);
        return;
      }

      // 3. Direct bypass route
      if (path == "/bypass-me/direct")
      {
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync("""{"direct":true}""");
        return;
      }

      // 4. Egress relay route
      if (path == "/relay" && ctx.Request.Method == "POST")
      {
        var auth = ctx.Request.Headers.Authorization.FirstOrDefault();
        using var reader = new StreamReader(ctx.Request.Body, Encoding.UTF8);
        var body = await reader.ReadToEndAsync();
        var env = JsonNode.Parse(body)!.AsObject();
        recordedRelay.Enqueue(new RecordedRelay(auth, env));

        var targetUrl = env["url"]!.GetValue<string>();
        var method = env["method"]!.GetValue<string>();

        if (targetUrl.StartsWith("https://blocked.example.com", StringComparison.Ordinal))
        {
          ctx.Response.StatusCode = 403;
          ctx.Response.Headers["X-Relay-Error"] = "1";
          ctx.Response.ContentType = "application/json";
          await ctx.Response.WriteAsync("""{"error":"Host blocked.example.com is blocked by egress policy."}""");
          return;
        }
        if (targetUrl.StartsWith("https://relay-down.example.com", StringComparison.Ordinal))
        {
          ctx.Response.StatusCode = 502;
          await ctx.Response.WriteAsync("Bad Gateway");
          return;
        }
        if (targetUrl.StartsWith("https://relay-proto.example.com", StringComparison.Ordinal))
        {
          ctx.Response.StatusCode = 200;
          await ctx.Response.WriteAsync("not a relay");
          return;
        }
        if (targetUrl.EndsWith("/slow-relay", StringComparison.Ordinal))
        {
          try { await Task.Delay(500, ctx.RequestAborted); }
          catch (OperationCanceledException) { return; }
          ctx.Response.StatusCode = 200;
          ctx.Response.Headers["X-Relay-Status"] = "200";
          await ctx.Response.WriteAsync("""{"late":true}""");
          return;
        }

        ctx.Response.StatusCode = 200;
        ctx.Response.Headers["Access-Control-Allow-Origin"] = "*";
        ctx.Response.Headers["X-Upstream"] = "yes";

        if (targetUrl.Contains("/missing", StringComparison.Ordinal))
        {
          ctx.Response.Headers["X-Relay-Status"] = "404";
          ctx.Response.ContentType = "application/json";
          await ctx.Response.WriteAsync("""{"error":"not found"}""");
        }
        else if (targetUrl.EndsWith("/plain", StringComparison.Ordinal))
        {
          ctx.Response.Headers["X-Relay-Status"] = "200";
          ctx.Response.ContentType = "text/plain";
          await ctx.Response.WriteAsync("plain text response");
        }
        else if (targetUrl.EndsWith("/redir-302-cross", StringComparison.Ordinal))
        {
          ctx.Response.Headers["X-Relay-Status"] = "302";
          ctx.Response.Headers.Location = "https://other.example.com/landed";
        }
        else if (targetUrl.EndsWith("/redir-307-same", StringComparison.Ordinal))
        {
          ctx.Response.Headers["X-Relay-Status"] = "307";
          ctx.Response.Headers.Location = "/landed-307";
        }
        else if (targetUrl.EndsWith("/redir-loop", StringComparison.Ordinal))
        {
          ctx.Response.Headers["X-Relay-Status"] = "302";
          ctx.Response.Headers.Location = "/redir-loop";
        }
        else if (targetUrl.EndsWith("/redir-ftp", StringComparison.Ordinal))
        {
          ctx.Response.Headers["X-Relay-Status"] = "302";
          ctx.Response.Headers.Location = "ftp://evil.example/x";
        }
        else
        {
          ctx.Response.Headers["X-Relay-Status"] = "200";
          ctx.Response.ContentType = "application/json";
          await ctx.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            echoUrl = targetUrl,
            echoMethod = method,
            hasAuth = env["headers"]?["authorization"] != null,
            hasCookie = env["headers"]?["cookie"] != null,
            hasBody = env.ContainsKey("bodyBase64")
          }));
        }
        return;
      }

      ctx.Response.StatusCode = 404;
    });
    await httpServer.StartAsync();
    baseUrl = httpServer.Urls.Single();

    // HTTPS server for uptime TLS verification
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
      ctx.Response.StatusCode = 200;
      ctx.Response.ContentType = "text/plain";
      await ctx.Response.WriteAsync("secure");
    });
    await httpsServer.StartAsync();
    var httpsBaseUrl = httpsServer.Urls.Single().Replace("127.0.0.1", "localhost", StringComparison.Ordinal);

    var publishedRaw = await Published.Run(
      "network-auth-vendors.mjs",
      JsonSerializer.Serialize(new { baseUrl, httpsBaseUrl, caPem }));
    var published = JsonNode.Parse(publishedRaw)!.AsObject();

    var jsSupaWire = recordedSupa.ToArray();
    var jsRelayWire = recordedRelay.ToArray();
    recordedSupa.Clear();
    recordedRelay.Clear();

    using var manualHandler = new HttpClientHandler { AllowAutoRedirect = false };
    using var httpClient = new HttpClient(manualHandler);

    // =========================================================================
    // 1. @molecule/api-external-auth-supabase
    // =========================================================================
    var supaExp = published["supabase"]!.AsObject();
    var envMap = new Dictionary<string, string?>();
    var supa = new SupabaseExternalAuth(httpClient, env: k => envMap.GetValueOrDefault(k));

    CompareOutcome(supaExp["supaEmptyToken"]!.AsObject(), await CaptureAsync(() => supa.VerifyUserToken("")), "supa.emptyToken");
    CompareOutcome(supaExp["supaUnconfigured"]!.AsObject(), await CaptureAsync(() => supa.VerifyUserToken("some-jwt")), "supa.unconfigured");
    Assert.Equal(supaExp["supaHasServiceFalse"]!.GetValue<bool>(), supa.HasServiceRole());

    envMap["SUPABASE_URL"] = $"{baseUrl}/supabase";
    envMap["SUPABASE_ANON_KEY"] = "anon-1";
    CompareOutcome(supaExp["supaNoServiceErr"]!.AsObject(), CaptureSync(() => supa.GetServiceClient()), "supa.noService");

    envMap.Clear();
    envMap["SUPABASE_SERVICE_ROLE_KEY"] = "svc-1";
    CompareOutcome(supaExp["supaServiceNoUrlErr"]!.AsObject(), CaptureSync(() => supa.GetServiceClient()), "supa.serviceNoUrl");
    Assert.Equal(supaExp["supaHasServiceTrue"]!.GetValue<bool>(), supa.HasServiceRole());

    supa.ResetSupabase();
    envMap.Clear();
    envMap["VITE_SUPABASE_URL"] = $"{baseUrl}/supabase";
    envMap["VITE_SUPABASE_PUBLISHABLE_KEY"] = "pub-vite-key";
    CompareOutcome(supaExp["supaViteVerify"]!.AsObject(), await CaptureAsync(() => supa.VerifyUserToken("valid-user-jwt")), "supa.viteVerify");

    supa.ResetSupabase();
    envMap.Clear();
    envMap["SUPABASE_URL"] = "http://ignored.invalid";
    envMap["SUPABASE_ANON_KEY"] = "ignored";
    supa.ConfigureSupabase(new SupabaseSettings(Url: $"{baseUrl}/supabase"));
    supa.ConfigureSupabase(new SupabaseSettings(AnonKey: "cfg-anon-key"));
    CompareOutcome(supaExp["supaVerifyOk"]!.AsObject(), await CaptureAsync(() => supa.VerifyUserToken("valid-user-jwt")), "supa.verifyOk");
    CompareOutcome(supaExp["supaVerifyNoEmail"]!.AsObject(), await CaptureAsync(() => supa.VerifyUserToken("no-email-jwt")), "supa.verifyNoEmail");
    CompareOutcome(supaExp["supaVerifyNoId"]!.AsObject(), await CaptureAsync(() => supa.VerifyUserToken("no-id-jwt")), "supa.verifyNoId");
    CompareOutcome(supaExp["supaVerifyInvalid"]!.AsObject(), await CaptureAsync(() => supa.VerifyUserToken("expired-jwt")), "supa.verifyInvalid");

    supa.ResetSupabase();
    envMap.Clear();
    CompareOutcome(supaExp["supaAfterReset"]!.AsObject(), await CaptureAsync(() => supa.VerifyUserToken("after-reset")), "supa.afterReset");

    var csSupaWire = recordedSupa.ToArray();
    Assert.Equal(jsSupaWire.Length, csSupaWire.Length);
    for (int i = 0; i < jsSupaWire.Length; i++)
    {
      Assert.Equal(jsSupaWire[i], csSupaWire[i]);
    }

    // =========================================================================
    // 2. @molecule/api-uptime-fetch
    // =========================================================================
    var upExp = published["uptime"]!.AsObject();
    var strictUptime = new FetchUptimeMonitor();
    var localUptime = new FetchUptimeMonitor(new FetchUptimeConfig(
      AllowPrivateTargets: true,
      Resolve: host => Task.FromResult<ResolvedAddress?>(host is "localhost" or "127.0.0.1" ? new ResolvedAddress("127.0.0.1", 4) : null),
      CertificateValidator: (_, cert, _, _) => cert is X509Certificate2 c2 && c2.Thumbprint == tlsCert.Thumbprint));

    CompareOutcome(upExp["upBadUrl"]!.AsObject(), await CaptureAsync(() => localUptime.Probe(new JsonObject { ["url"] = "ftp://example.com" })), "uptime.badUrl");
    CompareOutcome(upExp["upHeadExpect"]!.AsObject(), await CaptureAsync(() => localUptime.Probe(new JsonObject { ["url"] = "https://example.com", ["method"] = "HEAD", ["expectText"] = "ok" })), "uptime.headExpect");
    CompareProbe(upExp["upRefusedPrivate"]!.AsObject(), await strictUptime.Probe(new JsonObject { ["url"] = $"{baseUrl}/up/ok" }), "uptime.refusedPrivate");
    Assert.Equal(0, strictPrivateHits);

    var baseHost = new Uri(baseUrl).Host;
    var perHop = new FetchUptimeMonitor(new FetchUptimeConfig(
      Resolve: host => Task.FromResult<ResolvedAddress?>(host == baseHost ? new ResolvedAddress("127.0.0.1", 4) : null)));
    CompareProbe(upExp["upRedirectToMeta"]!.AsObject(), await perHop.Probe(new JsonObject { ["url"] = $"{baseUrl}/up/redir-meta" }), "uptime.redirMeta");

    CompareProbe(upExp["upOk"]!.AsObject(), await localUptime.Probe(new JsonObject { ["url"] = $"{baseUrl}/up/ok", ["expectText"] = "\"ok\"" }), "uptime.ok");
    CompareProbe(upExp["upMissingText"]!.AsObject(), await localUptime.Probe(new JsonObject { ["url"] = $"{baseUrl}/up/ok", ["expectText"] = "missing" }), "uptime.missingText");
    CompareProbe(upExp["up503"]!.AsObject(), await localUptime.Probe(new JsonObject { ["url"] = $"{baseUrl}/up/503" }), "uptime.503");
    CompareProbe(upExp["upHead"]!.AsObject(), await localUptime.Probe(new JsonObject { ["url"] = $"{baseUrl}/up/ok", ["method"] = "HEAD" }), "uptime.head");
    CompareProbe(upExp["upRedirect302"]!.AsObject(), await localUptime.Probe(new JsonObject { ["url"] = $"{baseUrl}/up/redir-ok", ["expectText"] = "\"ok\"" }), "uptime.redir302");
    CompareProbe(upExp["upRedirect303Head"]!.AsObject(), await localUptime.Probe(new JsonObject { ["url"] = $"{baseUrl}/up/redir-303", ["method"] = "HEAD" }), "uptime.redir303Head");
    CompareProbe(upExp["upRedirectLoop"]!.AsObject(), await localUptime.Probe(new JsonObject { ["url"] = $"{baseUrl}/up/redir-loop" }), "uptime.redirLoop");
    CompareProbe(upExp["upRedirectFtp"]!.AsObject(), await localUptime.Probe(new JsonObject { ["url"] = $"{baseUrl}/up/redir-ftp" }), "uptime.redirFtp");
    CompareProbe(upExp["upSlow"]!.AsObject(), await localUptime.Probe(new JsonObject { ["url"] = $"{baseUrl}/up/slow", ["degradedLatencyMs"] = 10 }), "uptime.slow", variableLatencyMessage: true);
    CompareProbe(upExp["upConnRefused"]!.AsObject(), await localUptime.Probe(new JsonObject { ["url"] = "http://127.0.0.1:1/" }), "uptime.connRefused");
    CompareProbe(upExp["upHugeBody"]!.AsObject(), await localUptime.Probe(new JsonObject { ["url"] = $"{baseUrl}/up/huge", ["expectText"] = "needle" }), "uptime.hugeBody");
    CompareProbe(upExp["upHttpsTls"]!.AsObject(), await localUptime.Probe(new JsonObject { ["url"] = $"{httpsBaseUrl}/up/tls", ["expectText"] = "secure" }), "uptime.httpsTls");

    // Untrusted TLS certificate must resolve as down under default validator
    var untrustedTls = await new FetchUptimeMonitor(new FetchUptimeConfig(AllowPrivateTargets: true))
      .Probe(new JsonObject { ["url"] = $"{httpsBaseUrl}/up/tls" });
    Assert.Equal("down", untrustedTls["status"]!.GetValue<string>());

    // =========================================================================
    // 3. @molecule/api-http-relay
    // =========================================================================
    var relExp = published["relay"]!.AsObject();
    var expUtils = relExp["relayUtils"]!.AsObject();
    Assert.Equal(expUtils["status200"]!.GetValue<string>(), HttpRelayProvider.StatusTextFor(200));
    Assert.Equal(expUtils["status413"]!.GetValue<string>(), HttpRelayProvider.StatusTextFor(413));
    Assert.Equal(expUtils["status422"]!.GetValue<string>(), HttpRelayProvider.StatusTextFor(422));
    Assert.Equal(expUtils["status418"]!.GetValue<string>(), HttpRelayProvider.StatusTextFor(418));
    Assert.Equal(expUtils["authPair"]!.GetValue<string>(), HttpRelayProvider.AuthorizationFor("proj-1:secret-mac"));
    Assert.Equal(expUtils["authAlreadyEncoded"]!.GetValue<string>(), HttpRelayProvider.AuthorizationFor("cHJvai0xOnNlY3JldA=="));
    Assert.Equal(expUtils["authWithBasic"]!.GetValue<string>(), HttpRelayProvider.AuthorizationFor("Basic proj-1:secret-mac"));
    Assert.Equal(expUtils["isEndpointSame"]!.GetValue<bool>(), HttpRelayProvider.IsRelayEndpoint(
      new Uri("https://api.molecule.dev/api/egress-relay/?x=1"),
      new Uri("https://api.molecule.dev/api/egress-relay")));
    Assert.Equal(expUtils["isEndpointDiff"]!.GetValue<bool>(), HttpRelayProvider.IsRelayEndpoint(
      new Uri("https://api.molecule.dev/api/other"),
      new Uri("https://api.molecule.dev/api/egress-relay")));

    CompareOutcome(relExp["relayNoUrl"]!.AsObject(), await CaptureAsync(() => new HttpRelayProvider(httpClient, env: _ => null).Request("https://upstream.test/a")), "relay.noUrl");
    CompareOutcome(relExp["relayNoCred"]!.AsObject(), await CaptureAsync(() => new HttpRelayProvider(httpClient, options: new(RelayUrl: $"{baseUrl}/relay"), env: _ => null).Request("https://upstream.test/a")), "relay.noCred");
    CompareOutcome(relExp["relayBadUrl"]!.AsObject(), await CaptureAsync(() => new HttpRelayProvider(httpClient, options: new(RelayUrl: "not-a-url", Credential: "p:m"), env: _ => null).Request("https://upstream.test/a")), "relay.badUrl");

    var relay = new HttpRelayProvider(
      httpClient,
      options: new RelayOptions(
        RelayUrl: $"{baseUrl}/relay",
        Credential: "proj-1:mac-secret",
        MaxRedirects: 2,
        Bypass: u => u.AbsolutePath.StartsWith("/bypass-me", StringComparison.Ordinal)),
      env: _ => null);

    var getJson = await relay.Request("/items", new JsonObject
    {
      ["method"] = "GET",
      ["baseURL"] = "https://api.example.com",
      ["params"] = new JsonObject { ["q"] = "hello world", ["page"] = 2 },
      ["headers"] = new JsonObject { ["X-Custom"] = "val" }
    });
    Assert.Equal(relExp["relayGetJson"]!["value"]!["status"]!.GetValue<int>(), getJson.Status);
    Assert.Equal(relExp["relayGetJson"]!["value"]!["statusText"]!.GetValue<string>(), getJson.StatusText);
    AssertJsonEqual(relExp["relayGetJson"]!["value"]!["data"], getJson.Data, "relay.getJson.data");
    Assert.Equal("yes", getJson.Headers["x-upstream"]);
    Assert.False(getJson.Headers.ContainsKey("x-relay-status"));
    Assert.False(getJson.Headers.ContainsKey("access-control-allow-origin"));

    var postJson = await relay.Request("https://api.example.com/items", new JsonObject
    {
      ["method"] = "POST",
      ["body"] = new JsonObject { ["name"] = "Widget" },
      ["headers"] = new JsonObject { ["Authorization"] = "Bearer up-tok" }
    });
    AssertJsonEqual(relExp["relayPostJson"]!["value"]!["data"], postJson.Data, "relay.postJson.data");

    var getText = await relay.Request("https://api.example.com/plain", new JsonObject { ["method"] = "GET", ["responseType"] = "text" });
    AssertJsonEqual(relExp["relayGetText"]!["value"]!["data"], getText.Data, "relay.getText.data");

    var nonJson = await relay.Request("https://api.example.com/plain", new JsonObject { ["method"] = "GET" });
    Assert.Null(nonJson.Data);
    Assert.Null(relExp["relayNonJsonAsJson"]!["value"]!["data"]);

    CompareOutcome(relExp["relayUpstream404"]!.AsObject(), await CaptureAsync(() => relay.Request("https://api.example.com/missing")), "relay.upstream404");
    CompareOutcome(relExp["relayRefused403"]!.AsObject(), await CaptureAsync(() => relay.Request("https://blocked.example.com/secret")), "relay.refused403");
    CompareOutcome(relExp["relayUnavailable502"]!.AsObject(), await CaptureAsync(() => relay.Request("https://relay-down.example.com/x")), "relay.unavailable502");
    CompareOutcome(relExp["relayProtocolErr"]!.AsObject(), await CaptureAsync(() => relay.Request("https://relay-proto.example.com/x")), "relay.protocolErr");

    var redir302 = await relay.Request("https://api.example.com/redir-302-cross", new JsonObject
    {
      ["method"] = "POST",
      ["body"] = new JsonObject { ["secret"] = "drop-me" },
      ["headers"] = new JsonObject { ["Authorization"] = "Bearer drop-me", ["Cookie"] = "sid=1", ["X-Keep"] = "yes" }
    });
    AssertJsonEqual(relExp["relayRedirect302Cross"]!["value"]!["data"], redir302.Data, "relay.redir302Cross");

    var redir307 = await relay.Request("https://api.example.com/redir-307-same", new JsonObject
    {
      ["method"] = "POST",
      ["body"] = new JsonObject { ["keep"] = true },
      ["headers"] = new JsonObject { ["Authorization"] = "Bearer keep-me" }
    });
    AssertJsonEqual(relExp["relayRedirect307Same"]!["value"]!["data"], redir307.Data, "relay.redir307Same");

    var manualRes = await relay.RelayFetchAsync("https://api.example.com/redir-302-cross", "GET", redirect: "manual");
    var expManual = relExp["relayRedirectManual"]!["value"]!.AsObject();
    Assert.Equal(expManual["status"]!.GetValue<int>(), manualRes.Status);
    Assert.Equal(expManual["statusText"]!.GetValue<string>(), manualRes.StatusText);
    Assert.Equal(expManual["location"]!.GetValue<string>(), manualRes.Headers["location"]);
    Assert.Equal(expManual["redirected"]!.GetValue<bool>(), manualRes.Redirected);

    CompareOutcome(relExp["relayRedirectError"]!.AsObject(), await CaptureAsync(() => relay.Request("https://api.example.com/redir-302-cross", new JsonObject { ["redirect"] = "error" })), "relay.redirError");
    CompareOutcome(relExp["relayRedirectLoop"]!.AsObject(), await CaptureAsync(() => relay.Request("https://api.example.com/redir-loop")), "relay.redirLoop");
    CompareOutcome(relExp["relayRedirectFtp"]!.AsObject(), await CaptureAsync(() => relay.Request("https://api.example.com/redir-ftp")), "relay.redirFtp");

    var bypassRes = await relay.Request($"{baseUrl}/bypass-me/direct");
    AssertJsonEqual(relExp["relayBypass"]!["value"]!["data"], bypassRes.Data, "relay.bypass");

    CompareOutcome(relExp["relayTimeout"]!.AsObject(), await CaptureAsync(() => relay.Request("https://api.example.com/slow-relay", new JsonObject { ["timeout"] = 120 })), "relay.timeout");

    // Verify exact relay wire envelopes match between published JS and C#
    var csRelayWire = recordedRelay.ToArray();
    Assert.Equal(jsRelayWire.Length, csRelayWire.Length);
    for (int i = 0; i < jsRelayWire.Length; i++)
    {
      Assert.Equal(jsRelayWire[i].Authorization, csRelayWire[i].Authorization);
      AssertJsonEqual(jsRelayWire[i].Envelope, csRelayWire[i].Envelope, $"relay wire[{i}]");
    }

    AssertSecretsMatch("@molecule/api-http-relay", relExp["secrets"]!.AsArray());
  }
}
