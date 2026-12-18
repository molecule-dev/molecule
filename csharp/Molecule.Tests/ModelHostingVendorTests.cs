using System.Collections.Concurrent;
using System.Security.Cryptography;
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

public class ModelHostingVendorTests
{
  private sealed record RecordedRequest(
    string Method,
    string RawTarget,
    string? Authorization,
    string? ContentType,
    string? ModalKey,
    string? ModalSecret,
    string? ModalHost,
    string Body);

  private static void AssertJsonEqual(JsonNode? expected, JsonNode? actual, string label)
  {
    var normalized = actual is null ? null : JsonNode.Parse(actual.ToJsonString());
    Assert.True(
      JsonNode.DeepEquals(expected, normalized),
      $"{label}:\nexpected: {expected?.ToJsonString()}\nactual:   {normalized?.ToJsonString()}");
  }

  private static JsonObject CaptureSync(Func<JsonNode?> action)
  {
    try
    {
      return new JsonObject { ["value"] = action() };
    }
    catch (Exception ex)
    {
      return FormatError(ex);
    }
  }

  private static async Task<JsonObject> CaptureAsync(Func<Task<JsonNode?>> action)
  {
    try
    {
      return new JsonObject { ["value"] = await action() };
    }
    catch (Exception ex)
    {
      return FormatError(ex);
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
      return FormatError(ex);
    }
  }

  private static JsonObject FormatError(Exception ex)
  {
    var obj = new JsonObject { ["error"] = ex.Message };
    switch (ex)
    {
      case CloudRunApiException cr:
        obj["status"] = cr.Status;
        if (cr.Code is not null) obj["code"] = cr.Code;
        break;
      case DockerApiException dk:
        obj["status"] = dk.Status;
        break;
      case KoyebApiException ky:
        obj["status"] = ky.Status;
        if (ky.Code is not null) obj["code"] = ky.Code;
        break;
      case RunPodApiException rp:
        obj["status"] = rp.Status;
        break;
      case ConfigNotConfiguredException cfg:
        obj["statusCode"] = cfg.StatusCode;
        obj["errorKey"] = cfg.ErrorKey;
        break;
    }
    return obj;
  }

  private static void AssertSecretsMatch(string packageName, JsonArray expectedDefs)
  {
    var secrets = new Secrets(new Bonds([]), new InstalledBonds([packageName]));
    foreach (var node in expectedDefs)
    {
      var def = node!.AsObject();
      var actual = secrets.GetSecretDefinition(def["key"]!.GetValue<string>());
      Assert.NotNull(actual);
      Assert.Equal(def["description"]!.GetValue<string>(), actual.Description);
      Assert.Equal(def["required"]!.GetValue<bool>(), actual.Required);
      Assert.Equal(def["helpUrl"]?.GetValue<string>(), actual.HelpUrl);
      Assert.Equal(def["example"]?.GetValue<string>(), actual.Example);
      Assert.Equal(def["default"]?.GetValue<string>(), actual.Default);
    }
  }

  private static void AssertWireMatch(
    IReadOnlyList<RecordedRequest> expected,
    IReadOnlyList<RecordedRequest> actual,
    RSA? jwtVerifyKey = null)
  {
    Assert.Equal(expected.Count, actual.Count);
    for (var i = 0; i < expected.Count; i++)
    {
      var e = expected[i];
      var a = actual[i];
      Assert.Equal(e.Method, a.Method);
      Assert.Equal(e.RawTarget, a.RawTarget);
      Assert.Equal(e.Authorization, a.Authorization);
      if (e.Body.Length > 0 || a.Body.Length > 0)
        Assert.Equal(e.ContentType, a.ContentType);
      Assert.Equal(e.ModalKey, a.ModalKey);
      Assert.Equal(e.ModalSecret, a.ModalSecret);
      Assert.Equal(e.ModalHost, a.ModalHost);

      if (e.ContentType == "application/x-www-form-urlencoded" && jwtVerifyKey is not null)
      {
        AssertTokenExchangeBodyMatch(e.Body, a.Body, jwtVerifyKey, $"wire[{i}]");
      }
      else if (e.Body.Length > 0)
      {
        AssertJsonEqual(JsonNode.Parse(e.Body), JsonNode.Parse(a.Body), $"wire[{i}] body ({e.Method} {e.RawTarget})");
      }
      else
      {
        Assert.Equal("", a.Body);
      }
    }
  }

  private static void AssertTokenExchangeBodyMatch(string expectedBody, string actualBody, RSA verifyKey, string label)
  {
    static Dictionary<string, string> ParseForm(string raw)
    {
      var dict = new Dictionary<string, string>(StringComparer.Ordinal);
      foreach (var pair in raw.Split('&', StringSplitOptions.RemoveEmptyEntries))
      {
        var idx = pair.IndexOf('=');
        var k = Uri.UnescapeDataString((idx >= 0 ? pair[..idx] : pair).Replace('+', ' '));
        var v = idx >= 0 ? Uri.UnescapeDataString(pair[(idx + 1)..].Replace('+', ' ')) : "";
        dict[k] = v;
      }
      return dict;
    }

    static byte[] FromBase64Url(string input)
    {
      var padded = input.Replace('-', '+').Replace('_', '/');
      var mod = padded.Length % 4;
      if (mod > 0) padded += new string('=', 4 - mod);
      return Convert.FromBase64String(padded);
    }

    (JsonObject Header, JsonObject Payload) VerifyJwt(string jwt)
    {
      var parts = jwt.Split('.');
      Assert.Equal(3, parts.Length);
      var unsigned = Encoding.UTF8.GetBytes($"{parts[0]}.{parts[1]}");
      var sig = FromBase64Url(parts[2]);
      Assert.True(verifyKey.VerifyData(unsigned, sig, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1), $"{label}: invalid RS256 signature");
      var header = JsonNode.Parse(Encoding.UTF8.GetString(FromBase64Url(parts[0])))!.AsObject();
      var payload = JsonNode.Parse(Encoding.UTF8.GetString(FromBase64Url(parts[1])))!.AsObject();
      var iat = payload["iat"]!.GetValue<long>();
      var exp = payload["exp"]!.GetValue<long>();
      Assert.Equal(3600L, exp - iat);
      payload.Remove("iat");
      payload.Remove("exp");
      return (header, payload);
    }

    var ef = ParseForm(expectedBody);
    var af = ParseForm(actualBody);
    Assert.Equal(ef["grant_type"], af["grant_type"]);
    var (eh, ep) = VerifyJwt(ef["assertion"]);
    var (ah, ap) = VerifyJwt(af["assertion"]);
    AssertJsonEqual(eh, ah, $"{label} jwt header");
    AssertJsonEqual(ep, ap, $"{label} jwt payload");
  }

  private static HttpClient CreateManualHttpClient(HttpMessageHandler? inner = null)
  {
    var handler = inner ?? new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false };
    return new HttpClient(handler);
  }

  private sealed class ModalRoutingHandler(string targetBaseUrl) : DelegatingHandler(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
  {
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
      if (request.RequestUri is { } uri && uri.Host.EndsWith(".modal.run", StringComparison.OrdinalIgnoreCase))
      {
        request.Headers.TryAddWithoutValidation("x-modal-host", uri.Host);
        request.RequestUri = new Uri($"{targetBaseUrl}/modal-health{uri.PathAndQuery}");
      }
      return base.SendAsync(request, cancellationToken);
    }
  }

  [Fact]
  public async Task PublishedCloudRunModelHosting()
  {
    using var rsa = RSA.Create(2048);
    var privateKeyPem = rsa.ExportPkcs8PrivateKeyPem();
    var serviceAccountJson = JsonSerializer.Serialize(new
    {
      client_email = "deployer@acme.iam.gserviceaccount.com",
      private_key = privateKeyPem,
      private_key_id = "kid-1"
    });
    var parsedKey = CloudRunModelHostingProvider.ParseServiceAccountKey(serviceAccountJson);
    var keyNoKid = new CloudRunServiceAccountKey(parsedKey.ClientEmail, parsedKey.PrivateKey);

    var recorded = new ConcurrentQueue<RecordedRequest>();
    var layaExists = false;
    var slowExists = false;
    var layaPoll = 0;
    var layaMin = 0;
    var layaMax = 3;
    var layaConc = 8;
    var concurrentHits = 0;

    void ResetState()
    {
      recorded.Clear();
      layaExists = false;
      slowExists = false;
      layaPoll = 0;
      layaMin = 0;
      layaMax = 3;
      layaConc = 8;
      Interlocked.Exchange(ref concurrentHits, 0);
    }

    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    builder.Logging.ClearProviders();
    await using var server = builder.Build();
    server.Run(async http =>
    {
      var rawTarget = http.Features.Get<IHttpRequestFeature>()!.RawTarget;
      var path = rawTarget.Split('?')[0];
      using var reader = new StreamReader(http.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync(http.RequestAborted);
      recorded.Enqueue(new RecordedRequest(
        http.Request.Method,
        rawTarget,
        http.Request.Headers.Authorization.FirstOrDefault(),
        http.Request.Headers.ContentType.FirstOrDefault(),
        null,
        null,
        null,
        body));

      http.Response.ContentType = "application/json";

      if (path == "/cloud-run-token")
      {
        var isIdToken = body.Contains("assertion=", StringComparison.Ordinal) &&
          Encoding.UTF8.GetString(Convert.FromBase64String(
            PadBase64(Uri.UnescapeDataString(body.Split("assertion=")[1].Split('&')[0]).Split('.')[1]))).Contains("target_audience", StringComparison.Ordinal);
        await http.Response.WriteAsync(isIdToken
          ? "{\"id_token\":\"idt-1\",\"expires_in\":3600}"
          : "{\"access_token\":\"at-1\",\"expires_in\":3600}", http.RequestAborted);
        return;
      }
      if (path == "/cloud-run-token-concurrent")
      {
        Interlocked.Increment(ref concurrentHits);
        await Task.Delay(25, http.RequestAborted);
        await http.Response.WriteAsync("{\"id_token\":\"idt-concurrent\",\"expires_in\":3600}", http.RequestAborted);
        return;
      }
      if (path == "/cloud-run-token-fail")
      {
        http.Response.StatusCode = 401;
        await http.Response.WriteAsync("{\"error\":\"invalid_grant\"}", http.RequestAborted);
        return;
      }
      if (path == "/cloud-run/v2/projects/acme/locations/us-central1/services/laya")
      {
        if (http.Request.Method == "GET")
        {
          if (!layaExists)
          {
            http.Response.StatusCode = 404;
            await http.Response.WriteAsync("{\"error\":{\"status\":\"NOT_FOUND\"}}", http.RequestAborted);
            return;
          }
          layaPoll++;
          var ready = layaPoll != 1;
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            name = "projects/acme/locations/us-central1/services/laya",
            uri = "https://laya-abc-uc.a.run.app",
            createTime = "2026-09-30T00:00:00Z",
            reconciling = !ready,
            labels = new Dictionary<string, string> { ["managed-by"] = "molecule-model-hosting" },
            terminalCondition = new { type = "Ready", state = ready ? "CONDITION_SUCCEEDED" : "CONDITION_RECONCILING" },
            template = new
            {
              scaling = new { minInstanceCount = layaMin, maxInstanceCount = layaMax },
              maxInstanceRequestConcurrency = layaConc
            }
          }), http.RequestAborted);
          return;
        }
        if (http.Request.Method == "PATCH")
        {
          if (JsonNode.Parse(body) is JsonObject patchObj && patchObj["template"] is JsonObject tmpl)
          {
            if (tmpl["scaling"] is JsonObject sc)
            {
              if (sc["minInstanceCount"] is JsonValue mn && mn.TryGetValue<int>(out var minVal)) layaMin = minVal;
              if (sc["maxInstanceCount"] is JsonValue mx && mx.TryGetValue<int>(out var maxVal)) layaMax = maxVal;
            }
            if (tmpl["maxInstanceRequestConcurrency"] is JsonValue cv && cv.TryGetValue<int>(out var cVal)) layaConc = cVal;
          }
          await http.Response.WriteAsync("{\"name\":\"operations/patch-1\"}", http.RequestAborted);
          return;
        }
        if (http.Request.Method == "DELETE")
        {
          layaExists = false;
          await http.Response.WriteAsync("{\"name\":\"operations/delete-1\"}", http.RequestAborted);
          return;
        }
      }
      if (path == "/cloud-run/v2/projects/acme/locations/us-central1/services" && http.Request.Method == "POST")
      {
        var sid = http.Request.Query["serviceId"].ToString();
        if (sid == "laya") { layaExists = true; layaPoll = 0; }
        if (sid == "slow-svc") slowExists = true;
        await http.Response.WriteAsync("{\"name\":\"operations/create-1\"}", http.RequestAborted);
        return;
      }
      if (path == "/cloud-run/v2/projects/acme/locations/us-central1/services/slow-svc")
      {
        if (!slowExists)
        {
          http.Response.StatusCode = 404;
          await http.Response.WriteAsync("{}", http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync("{\"name\":\"projects/acme/locations/us-central1/services/slow-svc\",\"reconciling\":true,\"terminalCondition\":{\"type\":\"Ready\",\"state\":\"CONDITION_RECONCILING\"}}", http.RequestAborted);
        return;
      }
      if (path == "/cloud-run/v2/projects/acme/locations/us-central1/services/pub-svc")
      {
        await http.Response.WriteAsync("{\"name\":\"projects/acme/locations/us-central1/services/pub-svc\",\"uri\":\"https://pub-uc.a.run.app\",\"invokerIamDisabled\":true,\"reconciling\":false,\"terminalCondition\":{\"type\":\"Ready\",\"state\":\"CONDITION_SUCCEEDED\"}}", http.RequestAborted);
        return;
      }
      if (path == "/cloud-run/v2/projects/acme/locations/us-central1/services/missing")
      {
        http.Response.StatusCode = 404;
        await http.Response.WriteAsync("{\"error\":{\"status\":\"NOT_FOUND\"}}", http.RequestAborted);
        return;
      }
      if (path == "/cloud-run/v2/projects/acme/locations/us-central1/services/forbidden")
      {
        http.Response.StatusCode = 403;
        await http.Response.WriteAsync("{\"error\":{\"status\":\"PERMISSION_DENIED\",\"message\":\"denied\"}}", http.RequestAborted);
        return;
      }
      if (path == "/cloud-run/v2/projects/acme/locations/us-central1/services" && http.Request.Method == "GET")
      {
        var pt = http.Request.Query["pageToken"].ToString();
        if (string.IsNullOrEmpty(pt))
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            services = new object[]
            {
              new
              {
                name = "projects/acme/locations/us-central1/services/laya",
                uri = "https://laya-abc-uc.a.run.app",
                reconciling = false,
                labels = new Dictionary<string, string> { ["managed-by"] = "molecule-model-hosting" },
                terminalCondition = new { type = "Ready", state = "CONDITION_SUCCEEDED" },
                template = new { scaling = new { minInstanceCount = 0, maxInstanceCount = 3 } }
              },
              new
              {
                name = "projects/acme/locations/us-central1/services/unrelated",
                uri = "https://unrelated.a.run.app",
                reconciling = false,
                labels = new Dictionary<string, string> { ["managed-by"] = "other" },
                terminalCondition = new { type = "Ready", state = "CONDITION_SUCCEEDED" }
              }
            },
            nextPageToken = "p2"
          }), http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          services = new object[]
          {
            new
            {
              name = "projects/acme/locations/us-central1/services/laya-2",
              uri = "https://laya-2.a.run.app",
              reconciling = false,
              labels = new Dictionary<string, string> { ["managed-by"] = "molecule-model-hosting" },
              terminalCondition = new { type = "Ready", state = "CONDITION_SUCCEEDED" },
              template = new { scaling = new { minInstanceCount = 1, maxInstanceCount = 2 } }
            }
          }
        }), http.RequestAborted);
        return;
      }
      if (path == "/cloud-run/v2/projects/acme/locations/europe-west4/services" && http.Request.Method == "GET")
      {
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          services = new object[]
          {
            new
            {
              name = "projects/acme/locations/europe-west4/services/qwen-gpu",
              uri = "https://qwen-gpu.a.run.app",
              reconciling = false,
              labels = new Dictionary<string, string> { ["managed-by"] = "molecule-model-hosting" },
              terminalCondition = new { type = "Ready", state = "CONDITION_SUCCEEDED" },
              template = new
              {
                containers = new[] { new { resources = new { limits = new Dictionary<string, string> { ["nvidia.com/gpu"] = "1" } } } },
                nodeSelector = new { accelerator = "nvidia-l4" },
                scaling = new { minInstanceCount = 0, maxInstanceCount = 1 }
              }
            }
          }
        }), http.RequestAborted);
        return;
      }
      if (path == "/cloud-run/v2/projects/loop-proj/locations/us-central1/services")
      {
        await http.Response.WriteAsync("{\"services\":[],\"nextPageToken\":\"loop-tok\"}", http.RequestAborted);
        return;
      }
      http.Response.StatusCode = 404;
      await http.Response.WriteAsync("{}", http.RequestAborted);
    });
    await server.StartAsync();
    var baseUrl = server.Urls.Single();

    var expected = (await Published.RunJson("model-hosting-vendors.mjs", JsonSerializer.Serialize(new
    {
      vendor = "cloud-run",
      baseUrl,
      serviceAccountJson
    }))).AsObject();
    var expectedWire = recorded.ToArray();
    var expectedConcurrentHits = concurrentHits;
    Assert.Equal(1, expectedConcurrentHits);

    ResetState();

    static string? NoEnv(string _) => null;
    using var httpClient = CreateManualHttpClient();
    var provider = new CloudRunModelHostingProvider(
      httpClient,
      new CloudRunConfig(
        ProjectId: "acme",
        ServiceAccountJson: serviceAccountJson,
        RuntimeServiceAccount: "runner@acme.iam.gserviceaccount.com",
        ApiBaseUrl: $"{baseUrl}/cloud-run",
        TokenUrl: $"{baseUrl}/cloud-run-token",
        PollIntervalMs: 1),
      env: NoEnv);

    var cpuSpec = new ModelDeploySpec(
      Name: "laya",
      Image: "us-docker.pkg.dev/acme/models/laya-serve:0.3.1",
      Port: 8000,
      HealthPath: "/health",
      Accelerator: new ModelAccelerator("cpu"),
      Region: "us",
      Scaling: new ModelEndpointScaling(0, 3, 900, 8),
      Access: "private",
      Command: ["python3", "-m", "serve", "--port", "8000"],
      Env: new Dictionary<string, string> { ["LAYA_PRELOAD"] = "1" },
      SecretEnv: new Dictionary<string, string> { ["LAYA_API_KEY"] = "sk-top-secret" });
    var gpuSpec = new ModelDeploySpec(
      Name: "qwen-gpu",
      Image: "us-docker.pkg.dev/acme/models/qwen:1.0.0",
      Port: 8080,
      HealthPath: "/ready",
      Accelerator: new ModelAccelerator("gpu", 16),
      Region: "eu",
      Scaling: new ModelEndpointScaling(0, 2, 300),
      Access: "public",
      Cpu: 2,
      MemoryMb: 4096);

    var readySvc = JsonNode.Parse("""
      {
        "name": "projects/acme/locations/us-central1/services/laya",
        "uri": "https://laya-abc-uc.a.run.app",
        "createTime": "2026-09-30T00:00:00Z",
        "reconciling": false,
        "terminalCondition": { "type": "Ready", "state": "CONDITION_SUCCEEDED" },
        "template": {
          "scaling": { "minInstanceCount": 0, "maxInstanceCount": 3 },
          "maxInstanceRequestConcurrency": 8
        }
      }
      """)!.AsObject();
    var gpuSvc = JsonNode.Parse("""
      {
        "name": "projects/acme/locations/europe-west4/services/qwen-gpu",
        "uri": "https://qwen-gpu-uc.a.run.app",
        "reconciling": false,
        "terminalCondition": { "type": "Ready", "state": "CONDITION_SUCCEEDED" },
        "template": {
          "containers": [{ "resources": { "limits": { "nvidia.com/gpu": "1" } } }],
          "nodeSelector": { "accelerator": "nvidia-l4" },
          "scaling": { "minInstanceCount": 1, "maxInstanceCount": 2 }
        }
      }
      """)!.AsObject();

    var deployLogs = new List<string>();
    var updateLogs = new List<string>();
    var deployNew = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(cpuSpec, new ModelDeployOptions(l => deployLogs.Add(l)))));
    var deployUpdate = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(cpuSpec, new ModelDeployOptions(l => updateLogs.Add(l)))));
    var deployTimeout = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(cpuSpec with { Name = "slow-svc" }, new ModelDeployOptions(TimeoutMs: 25))));
    var getFound = await CaptureAsync(async () => (await provider.GetAsync("projects/acme/locations/us-central1/services/laya")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var getMissing = await CaptureAsync(async () => (await provider.GetAsync("projects/acme/locations/us-central1/services/missing")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var listed = await CaptureAsync(async () => new JsonArray((await provider.ListAsync()).Select(e => (JsonNode?)ModelHostingJson.ToJson(e)).ToArray()));
    var scaled = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.ScaleAsync("projects/acme/locations/us-central1/services/laya", new ModelEndpointScaling(1, 5, 600, 16))));
    var scaleMissing = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.ScaleAsync("projects/acme/locations/us-central1/services/missing", new ModelEndpointScaling(1, 2, 60))));
    var authPrivate1 = await CaptureAsync(async () => JsonSerializer.SerializeToNode(await provider.AuthHeadersAsync("projects/acme/locations/us-central1/services/laya")));
    var authPrivate2 = await CaptureAsync(async () => JsonSerializer.SerializeToNode(await provider.AuthHeadersAsync("projects/acme/locations/us-central1/services/laya")));
    var authPublic = await CaptureAsync(async () => JsonSerializer.SerializeToNode(await provider.AuthHeadersAsync("projects/acme/locations/us-central1/services/pub-svc")));
    var authMissing = await CaptureAsync(async () => JsonSerializer.SerializeToNode(await provider.AuthHeadersAsync("projects/acme/locations/us-central1/services/missing")));
    var removed = await CaptureVoidAsync(() => provider.RemoveAsync("projects/acme/locations/us-central1/services/laya"));
    var err403 = await CaptureAsync(async () => (await provider.GetAsync("projects/acme/locations/us-central1/services/forbidden")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var errBadPath = await CaptureAsync(async () => (await provider.GetAsync("projects/acme/../evil")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var errDupPage = await CaptureAsync(async () =>
    {
      var loopProv = new CloudRunModelHostingProvider(
        httpClient,
        new CloudRunConfig(ProjectId: "loop-proj", ServiceAccountJson: serviceAccountJson, ApiBaseUrl: $"{baseUrl}/cloud-run", TokenUrl: $"{baseUrl}/cloud-run-token", PollIntervalMs: 1),
        env: NoEnv);
      return new JsonArray((await loopProv.ListAsync()).Select(e => (JsonNode?)ModelHostingJson.ToJson(e)).ToArray());
    });

    var concurrentTokens = new GoogleTokenSource(httpClient, () => parsedKey, $"{baseUrl}/cloud-run-token-concurrent");
    var concurrentIds = await Task.WhenAll(
      concurrentTokens.IdTokenAsync("https://laya-abc-uc.a.run.app"),
      concurrentTokens.IdTokenAsync("https://laya-abc-uc.a.run.app"));
    Assert.Equal(1, concurrentHits);

    var tokenFailSource = new GoogleTokenSource(httpClient, () => parsedKey, $"{baseUrl}/cloud-run-token-fail");
    var tokenFail = await CaptureAsync(async () => JsonValue.Create(await tokenFailSource.AccessTokenAsync()));

    var actualWire = recorded.ToArray();

    AssertSecretsMatch("@molecule/api-model-hosting-cloud-run", expected["secrets"]!.AsArray());
    Assert.Equal(expected["name"]!.GetValue<string>(), provider.Name);
    AssertJsonEqual(expected["capabilities"], ModelHostingJson.ToJson(provider.Capabilities), "cloud-run capabilities");

    static JsonObject KeyToJson(CloudRunServiceAccountKey k)
    {
      var o = new JsonObject { ["client_email"] = k.ClientEmail, ["private_key"] = k.PrivateKey };
      if (k.PrivateKeyId is not null) o["private_key_id"] = k.PrivateKeyId;
      return o;
    }
    AssertJsonEqual(expected["parseValid"], CaptureSync(() => KeyToJson(CloudRunModelHostingProvider.ParseServiceAccountKey(serviceAccountJson))), "parseValid");
    AssertJsonEqual(expected["parseNoKid"], CaptureSync(() => KeyToJson(CloudRunModelHostingProvider.ParseServiceAccountKey(JsonSerializer.Serialize(new { client_email = keyNoKid.ClientEmail, private_key = keyNoKid.PrivateKey })))), "parseNoKid");
    AssertJsonEqual(expected["parseMissing"], CaptureSync(() => KeyToJson(CloudRunModelHostingProvider.ParseServiceAccountKey(null))), "parseMissing");
    AssertJsonEqual(expected["parseBadJson"], CaptureSync(() => KeyToJson(CloudRunModelHostingProvider.ParseServiceAccountKey("{not-json"))), "parseBadJson");
    AssertJsonEqual(expected["parseMissingFields"], CaptureSync(() => KeyToJson(CloudRunModelHostingProvider.ParseServiceAccountKey("{\"client_email\":\"a\"}"))), "parseMissingFields");

    Assert.Equal(
      expected["jwtWithKid"]!.GetValue<string>(),
      CloudRunModelHostingProvider.SignServiceAccountJwt(parsedKey, new Dictionary<string, string> { ["scope"] = CloudRunModelHostingProvider.CloudPlatformScope }, CloudRunModelHostingProvider.GoogleTokenUrl, 1000));
    Assert.Equal(
      expected["jwtWithoutKid"]!.GetValue<string>(),
      CloudRunModelHostingProvider.SignServiceAccountJwt(keyNoKid, new Dictionary<string, string> { ["target_audience"] = "https://laya-abc-uc.a.run.app" }, CloudRunModelHostingProvider.GoogleTokenUrl, 1000));
    AssertJsonEqual(
      expected["jwtBadKey"],
      CaptureSync(() => JsonValue.Create(CloudRunModelHostingProvider.SignServiceAccountJwt(new CloudRunServiceAccountKey("a@b", "not-a-pem"), new Dictionary<string, string> { ["scope"] = "x" }, CloudRunModelHostingProvider.GoogleTokenUrl, 1000))),
      "jwtBadKey");

    AssertJsonEqual(expected["toRunCpu"], CloudRunModelHostingProvider.ToRunService(cpuSpec, "runner@acme.iam.gserviceaccount.com"), "toRunCpu");
    AssertJsonEqual(expected["toRunGpu"], CloudRunModelHostingProvider.ToRunService(gpuSpec), "toRunGpu");
    AssertJsonEqual(expected["toRunGpuCustom"], CloudRunModelHostingProvider.ToRunService(gpuSpec with { Accelerator = new ModelAccelerator("gpu", 24, "nvidia-l4-custom") }), "toRunGpuCustom");

    AssertJsonEqual(expected["fromReady"], ModelHostingJson.ToJson(CloudRunModelHostingProvider.FromRunService(readySvc)), "fromReady");
    var deployingSvc = (JsonObject)readySvc.DeepClone();
    deployingSvc["reconciling"] = true;
    AssertJsonEqual(expected["fromDeploying"], ModelHostingJson.ToJson(CloudRunModelHostingProvider.FromRunService(deployingSvc)), "fromDeploying");
    var failedSvc = (JsonObject)readySvc.DeepClone();
    failedSvc["terminalCondition"] = new JsonObject { ["type"] = "Ready", ["state"] = "CONDITION_FAILED", ["message"] = "image pull failed" };
    AssertJsonEqual(expected["fromFailed"], ModelHostingJson.ToJson(CloudRunModelHostingProvider.FromRunService(failedSvc)), "fromFailed");
    AssertJsonEqual(expected["fromGpu"], ModelHostingJson.ToJson(CloudRunModelHostingProvider.FromRunService(gpuSvc)), "fromGpu");

    AssertJsonEqual(expected["badGpuRegion"], await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(gpuSpec with { Region = "us-west1" }))), "badGpuRegion");
    AssertJsonEqual(expected["missingProject"], await CaptureAsync(async () => ModelHostingJson.ToJson(await new CloudRunModelHostingProvider(httpClient, new CloudRunConfig(ServiceAccountJson: serviceAccountJson), env: NoEnv).DeployAsync(cpuSpec))), "missingProject");
    AssertJsonEqual(expected["missingKey"], await CaptureAsync(async () => ModelHostingJson.ToJson(await new CloudRunModelHostingProvider(httpClient, new CloudRunConfig(ProjectId: "acme", ApiBaseUrl: $"{baseUrl}/cloud-run", TokenUrl: $"{baseUrl}/cloud-run-token"), env: NoEnv).DeployAsync(cpuSpec))), "missingKey");

    AssertJsonEqual(expected["deployNew"], deployNew, "deployNew");
    AssertJsonEqual(expected["deployLogs"], JsonSerializer.SerializeToNode(deployLogs), "deployLogs");
    AssertJsonEqual(expected["deployUpdate"], deployUpdate, "deployUpdate");
    AssertJsonEqual(expected["updateLogs"], JsonSerializer.SerializeToNode(updateLogs), "updateLogs");
    AssertJsonEqual(expected["deployTimeout"], deployTimeout, "deployTimeout");
    AssertJsonEqual(expected["getFound"], getFound, "getFound");
    AssertJsonEqual(expected["getMissing"], getMissing, "getMissing");
    AssertJsonEqual(expected["listed"], listed, "listed");
    AssertJsonEqual(expected["scaled"], scaled, "scaled");
    AssertJsonEqual(expected["scaleMissing"], scaleMissing, "scaleMissing");
    AssertJsonEqual(expected["authPrivate1"], authPrivate1, "authPrivate1");
    AssertJsonEqual(expected["authPrivate2"], authPrivate2, "authPrivate2");
    AssertJsonEqual(expected["authPublic"], authPublic, "authPublic");
    AssertJsonEqual(expected["authMissing"], authMissing, "authMissing");
    AssertJsonEqual(expected["removed"], removed, "removed");
    AssertJsonEqual(expected["err403"], err403, "err403");
    AssertJsonEqual(expected["errBadPath"], errBadPath, "errBadPath");
    AssertJsonEqual(expected["errDupPage"], errDupPage, "errDupPage");
    AssertJsonEqual(expected["concurrentIds"], JsonSerializer.SerializeToNode(concurrentIds), "concurrentIds");
    AssertJsonEqual(expected["tokenFail"], tokenFail, "tokenFail");

    static bool IsDeterministicCloudRunRequest(RecordedRequest r) =>
      !r.RawTarget.Contains("slow-svc", StringComparison.Ordinal) &&
      !r.RawTarget.Contains("/cloud-run-token-concurrent", StringComparison.Ordinal);
    Assert.Contains(expectedWire, r => r.RawTarget.Contains("slow-svc", StringComparison.Ordinal));
    Assert.Contains(actualWire, r => r.RawTarget.Contains("slow-svc", StringComparison.Ordinal));
    AssertWireMatch(
      expectedWire.Where(IsDeterministicCloudRunRequest).ToArray(),
      actualWire.Where(IsDeterministicCloudRunRequest).ToArray(),
      rsa);
  }

  private static string PadBase64(string base64Url)
  {
    var s = base64Url.Replace('-', '+').Replace('_', '/');
    var mod = s.Length % 4;
    return mod > 0 ? s + new string('=', 4 - mod) : s;
  }

  [Fact]
  public async Task PublishedDockerModelHosting()
  {
    var recorded = new ConcurrentQueue<RecordedRequest>();
    var layaRunning = true;
    var healthHits = 0;
    var createdSet = new HashSet<string>(StringComparer.Ordinal);
    var healthPort = 0;

    void ResetState()
    {
      recorded.Clear();
      layaRunning = true;
      healthHits = 0;
      createdSet.Clear();
    }

    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    builder.Logging.ClearProviders();
    await using var server = builder.Build();
    server.Run(async http =>
    {
      var rawTarget = http.Features.Get<IHttpRequestFeature>()!.RawTarget;
      var path = rawTarget.Split('?')[0];
      using var reader = new StreamReader(http.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync(http.RequestAborted);
      recorded.Enqueue(new RecordedRequest(
        http.Request.Method,
        rawTarget,
        http.Request.Headers.Authorization.FirstOrDefault(),
        http.Request.Headers.ContentType.FirstOrDefault(),
        null,
        null,
        null,
        body));

      if (path == "/health")
      {
        healthHits++;
        if (healthHits == 1)
        {
          http.Response.StatusCode = 503;
          await http.Response.WriteAsync("warming", http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync("ok", http.RequestAborted);
        return;
      }
      if (path == "/never-healthy")
      {
        http.Response.StatusCode = 503;
        await http.Response.WriteAsync("still down", http.RequestAborted);
        return;
      }

      http.Response.ContentType = "application/json";
      if (path == "/docker-engine/images/create")
      {
        var fromImage = http.Request.Query["fromImage"].ToString();
        if (fromImage.Contains("bad-stream", StringComparison.Ordinal))
        {
          await http.Response.WriteAsync("{\"status\":\"Pulling\"}\n{\"error\":\"manifest unknown\"}", http.RequestAborted);
          return;
        }
        if (fromImage.Contains("bad-single", StringComparison.Ordinal))
        {
          await http.Response.WriteAsync("{\"error\":\"registry denied image pull\"}", http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync("{\"status\":\"Pulling\"}\n{\"status\":\"Done\"}", http.RequestAborted);
        return;
      }
      if (path == "/docker-engine/containers/create")
      {
        var name = http.Request.Query["name"].ToString();
        createdSet.Add(name);
        if (name == "molecule-model-laya") layaRunning = true;
        http.Response.StatusCode = 201;
        await http.Response.WriteAsync("{\"Id\":\"abc\",\"Warnings\":[]}", http.RequestAborted);
        return;
      }
      if (path == "/docker-engine/containers/json")
      {
        await http.Response.WriteAsync("[{\"Names\":[\"/molecule-model-laya\"]},{\"Names\":[\"/molecule-model-exited\"]}]", http.RequestAborted);
        return;
      }
      if (path.StartsWith("/docker-engine/containers/", StringComparison.Ordinal))
      {
        var rest = path["/docker-engine/containers/".Length..];
        if (http.Request.Method == "DELETE")
        {
          if (!createdSet.Remove(rest))
          {
            http.Response.StatusCode = 404;
            await http.Response.WriteAsync("", http.RequestAborted);
            return;
          }
          http.Response.StatusCode = 204;
          return;
        }
        if (rest.EndsWith("/start", StringComparison.Ordinal))
        {
          var id = rest[..^"/start".Length];
          if (id == "molecule-model-missing") { http.Response.StatusCode = 404; return; }
          if (id == "molecule-model-laya") layaRunning = true;
          http.Response.StatusCode = 204;
          return;
        }
        if (rest.EndsWith("/stop", StringComparison.Ordinal))
        {
          var id = rest[..^"/stop".Length];
          if (id == "molecule-model-laya") layaRunning = false;
          http.Response.StatusCode = 204;
          return;
        }
        if (rest.EndsWith("/json", StringComparison.Ordinal))
        {
          var id = rest[..^"/json".Length];
          if (id is "molecule-model-vanished" or "molecule-model-missing")
          {
            http.Response.StatusCode = 404;
            return;
          }
          if (id == "molecule-model-err-json")
          {
            http.Response.StatusCode = 500;
            await http.Response.WriteAsync("{\"message\":\"daemon exploded\"}", http.RequestAborted);
            return;
          }
          if (id == "molecule-model-err-plain")
          {
            http.Response.StatusCode = 500;
            http.Response.ContentType = "text/plain";
            await http.Response.WriteAsync("plain engine failure", http.RequestAborted);
            return;
          }
          if (id == "molecule-model-oom-crashed")
          {
            await http.Response.WriteAsync(JsonSerializer.Serialize(new
            {
              Id = "oom-1",
              Name = "/molecule-model-oom-crashed",
              State = new { Status = "exited", Running = false, Error = "OOMKilled" },
              Config = new { Labels = new Dictionary<string, string> { ["molecule.model-hosting.name"] = "oom-crashed", ["molecule.model-hosting.port"] = "8000" } }
            }), http.RequestAborted);
            return;
          }
          if (id == "molecule-model-exited")
          {
            await http.Response.WriteAsync(JsonSerializer.Serialize(new
            {
              Id = "ex-1",
              Name = "/molecule-model-exited",
              State = new { Status = "exited", Running = false },
              Config = new { Labels = new Dictionary<string, string> { ["molecule.model-hosting.name"] = "exited", ["molecule.model-hosting.port"] = "8000" } }
            }), http.RequestAborted);
            return;
          }
          if (id == "molecule-model-created")
          {
            await http.Response.WriteAsync(JsonSerializer.Serialize(new
            {
              Id = "cr-1",
              Name = "/molecule-model-created",
              State = new { Status = "created", Running = false },
              Config = new { Labels = new Dictionary<string, string> { ["molecule.model-hosting.name"] = "created", ["molecule.model-hosting.port"] = "8000" } }
            }), http.RequestAborted);
            return;
          }
          var shortName = id.StartsWith("molecule-model-", StringComparison.Ordinal) ? id["molecule-model-".Length..] : id;
          var running = id != "molecule-model-laya" || layaRunning;
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            Id = "abc",
            Name = $"/{id}",
            Created = "2026-09-30T00:00:00Z",
            State = new { Status = running ? "running" : "exited", Running = running },
            Config = new { Labels = new Dictionary<string, string> { ["molecule.model-hosting.name"] = shortName, ["molecule.model-hosting.port"] = "8000" } },
            HostConfig = new { DeviceRequests = new[] { new { Count = 1 } } },
            NetworkSettings = new
            {
              Ports = new Dictionary<string, object>
              {
                ["8000/tcp"] = new[] { new { HostIp = "127.0.0.1", HostPort = healthPort.ToString() } }
              }
            }
          }), http.RequestAborted);
          return;
        }
      }
      http.Response.StatusCode = 404;
    });
    await server.StartAsync();
    var baseUrl = server.Urls.Single();
    healthPort = new Uri(baseUrl).Port;

    var expected = (await Published.RunJson("model-hosting-vendors.mjs", JsonSerializer.Serialize(new
    {
      vendor = "docker",
      baseUrl,
      healthPort
    }))).AsObject();
    var expectedWire = recorded.ToArray();

    ResetState();

    using var httpClient = CreateManualHttpClient();
    Task<DockerResponse> HttpTransport(string method, string path, JsonNode? body, CancellationToken cancel) =>
      SendDockerHttpAsync(httpClient, baseUrl, method, path, body, cancel);

    var gpuSpec = new ModelDeploySpec(
      Name: "laya",
      Image: "ghcr.io/acme/laya-serve:0.3.1",
      Port: 8000,
      HealthPath: "/health",
      Accelerator: new ModelAccelerator("gpu", 16),
      Region: "local",
      Scaling: new ModelEndpointScaling(1, 1, 0),
      Access: "private",
      Command: ["serve", "--workers", "2"],
      Env: new Dictionary<string, string> { ["LAYA_PRELOAD"] = "1", ["OVERRIDE"] = "a" },
      SecretEnv: new Dictionary<string, string> { ["OVERRIDE"] = "b", ["API_KEY"] = "secret" },
      Cpu: 2.5,
      MemoryMb: 4096,
      ServerEnforcesAuth: true);
    var cpuSpec = gpuSpec with
    {
      Name = "cpu-model",
      Accelerator = new ModelAccelerator("cpu"),
      Access = "public",
      ServerEnforcesAuth = false
    };

    var provider = new DockerModelHostingProvider(
      httpClient,
      new DockerModelHostingConfig(
        PublicHost: "127.0.0.1",
        BindAddress: "127.0.0.1",
        Transport: HttpTransport,
        PollIntervalMs: 1));

    var deployLogs = new List<string>();
    var deployOk = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(gpuSpec, new ModelDeployOptions(l => deployLogs.Add(l)))));
    var deployPullStreamErr = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(gpuSpec with { Name = "pull-err", Image = "ghcr.io/acme/bad-stream:1" })));
    var deployPullSingleErr = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(gpuSpec with { Name = "pull-single", Image = "ghcr.io/acme/bad-single:1" })));
    var deployVanished = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(gpuSpec with { Name = "vanished" })));
    var deployFailedState = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(gpuSpec with { Name = "oom-crashed" })));
    var deployTimeout = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(gpuSpec with { Name = "unhealthy-slow", HealthPath = "/never-healthy" }, new ModelDeployOptions(TimeoutMs: 200))));
    var getRunning = await CaptureAsync(async () => (await provider.GetAsync("molecule-model-laya")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var getExited = await CaptureAsync(async () => (await provider.GetAsync("molecule-model-exited")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var getCreated = await CaptureAsync(async () => (await provider.GetAsync("molecule-model-created")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var getMissing = await CaptureAsync(async () => (await provider.GetAsync("molecule-model-missing")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var listed = await CaptureAsync(async () => new JsonArray((await provider.ListAsync()).Select(e => (JsonNode?)ModelHostingJson.ToJson(e)).ToArray()));
    var scaleStop = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.ScaleAsync("molecule-model-laya", new ModelEndpointScaling(0, 1, 0))));
    var scaleStart = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.ScaleAsync("molecule-model-laya", new ModelEndpointScaling(1, 1, 0))));
    var scaleMissing = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.ScaleAsync("molecule-model-missing", new ModelEndpointScaling(1, 1, 0))));
    var removed = await CaptureVoidAsync(() => provider.RemoveAsync("molecule-model-laya"));
    var auth = await CaptureAsync(async () => JsonSerializer.SerializeToNode(await provider.AuthHeadersAsync("molecule-model-laya")));
    var errJson = await CaptureAsync(async () => (await provider.GetAsync("molecule-model-err-json")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var errPlain = await CaptureAsync(async () => (await provider.GetAsync("molecule-model-err-plain")) is { } ep ? ModelHostingJson.ToJson(ep) : null);

    var actualWire = recorded.ToArray();

    AssertSecretsMatch("@molecule/api-model-hosting-docker", expected["secrets"]!.AsArray());
    Assert.Equal(expected["name"]!.GetValue<string>(), provider.Name);
    AssertJsonEqual(expected["capabilities"], ModelHostingJson.ToJson(provider.Capabilities), "docker capabilities");

    static JsonObject SplitToJson((string FromImage, string Tag) pair) =>
      new() { ["fromImage"] = pair.FromImage, ["tag"] = pair.Tag };
    AssertJsonEqual(expected["splitTagged"], SplitToJson(DockerModelHostingProvider.SplitImage("ghcr.io/acme/laya-serve:0.3.1")), "splitTagged");
    AssertJsonEqual(expected["splitRegistryPort"], SplitToJson(DockerModelHostingProvider.SplitImage("localhost:5000/laya")), "splitRegistryPort");
    AssertJsonEqual(expected["splitDigest"], SplitToJson(DockerModelHostingProvider.SplitImage("laya@sha256:abc")), "splitDigest");

    AssertJsonEqual(expected["createBodyGpu"], DockerModelHostingProvider.ToCreateBody(gpuSpec, "127.0.0.1", 1), "createBodyGpu");
    AssertJsonEqual(expected["createBodyGpuAll"], DockerModelHostingProvider.ToCreateBody(gpuSpec, "0.0.0.0", -1), "createBodyGpuAll");
    AssertJsonEqual(expected["createBodyCpu"], DockerModelHostingProvider.ToCreateBody(cpuSpec, "0.0.0.0", 1), "createBodyCpu");

    AssertJsonEqual(expected["refuseScaleZero"], await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(gpuSpec with { Scaling = new ModelEndpointScaling(0, 1, 0) }))), "refuseScaleZero");
    AssertJsonEqual(expected["refusePrivateNoAuth"], await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(gpuSpec with { ServerEnforcesAuth = false }))), "refusePrivateNoAuth");

    AssertJsonEqual(expected["deployOk"], deployOk, "deployOk");
    AssertJsonEqual(expected["deployLogs"], JsonSerializer.SerializeToNode(deployLogs), "deployLogs");
    AssertJsonEqual(expected["deployPullStreamErr"], deployPullStreamErr, "deployPullStreamErr");
    AssertJsonEqual(expected["deployPullSingleErr"], deployPullSingleErr, "deployPullSingleErr");
    AssertJsonEqual(expected["deployVanished"], deployVanished, "deployVanished");
    AssertJsonEqual(expected["deployFailedState"], deployFailedState, "deployFailedState");
    AssertJsonEqual(expected["deployTimeout"], deployTimeout, "deployTimeout");
    AssertJsonEqual(expected["getRunning"], getRunning, "getRunning");
    AssertJsonEqual(expected["getExited"], getExited, "getExited");
    AssertJsonEqual(expected["getCreated"], getCreated, "getCreated");
    AssertJsonEqual(expected["getMissing"], getMissing, "getMissing");
    AssertJsonEqual(expected["listed"], listed, "listed");
    AssertJsonEqual(expected["scaleStop"], scaleStop, "scaleStop");
    AssertJsonEqual(expected["scaleStart"], scaleStart, "scaleStart");
    AssertJsonEqual(expected["scaleMissing"], scaleMissing, "scaleMissing");
    AssertJsonEqual(expected["removed"], removed, "removed");
    AssertJsonEqual(expected["auth"], auth, "auth");
    AssertJsonEqual(expected["errJson"], errJson, "errJson");
    AssertJsonEqual(expected["errPlain"], errPlain, "errPlain");

    static bool IsDeterministicDockerRequest(RecordedRequest r) =>
      !r.RawTarget.Contains("unhealthy-slow", StringComparison.Ordinal) &&
      r.RawTarget != "/never-healthy";
    Assert.Contains(expectedWire, r => r.RawTarget == "/never-healthy");
    Assert.Contains(actualWire, r => r.RawTarget == "/never-healthy");
    AssertWireMatch(
      expectedWire.Where(IsDeterministicDockerRequest).ToArray(),
      actualWire.Where(IsDeterministicDockerRequest).ToArray());
  }

  private static async Task<DockerResponse> SendDockerHttpAsync(
    HttpClient http,
    string baseUrl,
    string method,
    string path,
    JsonNode? body,
    CancellationToken cancel)
  {
    using var req = new HttpRequestMessage(new HttpMethod(method), $"{baseUrl}/docker-engine{path}");
    if (body is not null)
    {
      req.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(body.ToJsonString()));
      req.Content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
    }
    using var res = await http.SendAsync(req, cancel);
    return new DockerResponse((int)res.StatusCode, await res.Content.ReadAsStringAsync(cancel));
  }

  [Fact]
  public async Task PublishedKoyebModelHosting()
  {
    var recorded = new ConcurrentQueue<RecordedRequest>();
    var layaAppExists = false;
    var layaSvcExists = false;
    var layaPoll = 0;
    JsonObject? storedDef = null;

    void ResetState()
    {
      recorded.Clear();
      layaAppExists = false;
      layaSvcExists = false;
      layaPoll = 0;
      storedDef = null;
    }

    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    builder.Logging.ClearProviders();
    await using var server = builder.Build();
    server.Run(async http =>
    {
      var rawTarget = http.Features.Get<IHttpRequestFeature>()!.RawTarget;
      var path = rawTarget.Split('?')[0];
      using var reader = new StreamReader(http.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync(http.RequestAborted);
      recorded.Enqueue(new RecordedRequest(
        http.Request.Method,
        rawTarget,
        http.Request.Headers.Authorization.FirstOrDefault(),
        http.Request.Headers.ContentType.FirstOrDefault(),
        null,
        null,
        null,
        body));

      http.Response.ContentType = "application/json";

      if (path == "/koyeb/v1/apps" && http.Request.Method == "GET")
      {
        var name = http.Request.Query["name"].ToString();
        if (name == "laya" && layaAppExists)
        {
          await http.Response.WriteAsync("{\"apps\":[{\"id\":\"app1\",\"name\":\"laya\",\"domains\":[{\"name\":\"laya-acme.koyeb.app\"}]}]}", http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync("{\"apps\":[]}", http.RequestAborted);
        return;
      }
      if (path == "/koyeb/v1/apps" && http.Request.Method == "POST")
      {
        var name = JsonNode.Parse(body)!["name"]!.GetValue<string>();
        var id = name == "laya" ? "app1" : $"app-{name}";
        if (name == "laya") layaAppExists = true;
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          app = new { id, name, domains = new[] { new { name = $"{name}-acme.koyeb.app" } } }
        }), http.RequestAborted);
        return;
      }
      if (path.StartsWith("/koyeb/v1/apps/", StringComparison.Ordinal))
      {
        var id = path["/koyeb/v1/apps/".Length..];
        if (http.Request.Method == "DELETE")
        {
          await http.Response.WriteAsync("{}", http.RequestAborted);
          return;
        }
        var appName = id switch
        {
          "app1" => "laya",
          "app2" => "laya-2",
          "app-other" => "different-app",
          _ => id.StartsWith("app-", StringComparison.Ordinal) ? id["app-".Length..] : id
        };
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          app = new { id, name = appName, domains = new[] { new { name = $"{appName}-acme.koyeb.app" } } }
        }), http.RequestAborted);
        return;
      }
      if (path == "/koyeb/v1/services" && http.Request.Method == "GET")
      {
        if (http.Request.Query.ContainsKey("app_id"))
        {
          var appId = http.Request.Query["app_id"].ToString();
          if (appId == "app1" && layaSvcExists)
          {
            await http.Response.WriteAsync("{\"services\":[{\"id\":\"s1\",\"name\":\"laya\",\"app_id\":\"app1\",\"status\":\"HEALTHY\",\"latest_deployment_id\":\"dep1\",\"created_at\":\"2026-09-30T00:00:00Z\"}]}", http.RequestAborted);
            return;
          }
          await http.Response.WriteAsync("{\"services\":[]}", http.RequestAborted);
          return;
        }
        var offset = http.Request.Query["offset"].ToString();
        if (offset == "0")
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            services = new object[]
            {
              new { id = "s1", name = "laya", app_id = "app1", status = "HEALTHY", latest_deployment_id = "dep1", created_at = "2026-09-30T00:00:00Z" },
              new { id = "s-other", name = "foreign-svc", app_id = "app-other", status = "HEALTHY" }
            },
            has_next = true
          }), http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          services = new object[]
          {
            new { id = "s2", name = "laya-2", app_id = "app2", status = "PAUSED", latest_deployment_id = "dep-gpu" }
          },
          has_next = false
        }), http.RequestAborted);
        return;
      }
      if (path == "/koyeb/v1/services" && http.Request.Method == "POST")
      {
        var reqObj = JsonNode.Parse(body)!.AsObject();
        var def = reqObj["definition"]!.AsObject();
        var name = def["name"]!.GetValue<string>();
        var appId = reqObj["app_id"]!.GetValue<string>();
        if (name == "laya")
        {
          layaSvcExists = true;
          layaPoll = 0;
          storedDef = (JsonObject)def.DeepClone();
          await http.Response.WriteAsync("{\"service\":{\"id\":\"s1\",\"name\":\"laya\",\"app_id\":\"app1\",\"status\":\"STARTING\",\"latest_deployment_id\":\"dep1\",\"created_at\":\"2026-09-30T00:00:00Z\"}}", http.RequestAborted);
          return;
        }
        if (name == "broken-svc")
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            service = new { id = "s-broken", name, app_id = appId, status = "UNHEALTHY", messages = new[] { "crashloop" } }
          }), http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          service = new { id = "s-slow", name, app_id = appId, status = "STARTING" }
        }), http.RequestAborted);
        return;
      }
      if (path.StartsWith("/koyeb/v1/services/", StringComparison.Ordinal))
      {
        var id = path["/koyeb/v1/services/".Length..];
        if (http.Request.Method == "PUT")
        {
          storedDef = (JsonObject)JsonNode.Parse(body)!["definition"]!.DeepClone();
          layaPoll = 1;
          await http.Response.WriteAsync("{\"service\":{\"id\":\"s1\",\"name\":\"laya\",\"app_id\":\"app1\",\"status\":\"HEALTHY\",\"latest_deployment_id\":\"dep1\",\"created_at\":\"2026-09-30T00:00:00Z\"}}", http.RequestAborted);
          return;
        }
        if (id == "missing")
        {
          http.Response.StatusCode = 404;
          await http.Response.WriteAsync("{}", http.RequestAborted);
          return;
        }
        if (id == "err-400")
        {
          http.Response.StatusCode = 400;
          await http.Response.WriteAsync("{\"code\":\"invalid_argument\",\"message\":\"bad\"}", http.RequestAborted);
          return;
        }
        if (id == "err-500")
        {
          http.Response.StatusCode = 500;
          await http.Response.WriteAsync("{\"code\":\"bad code with spaces!\"}", http.RequestAborted);
          return;
        }
        if (id == "s-broken")
        {
          await http.Response.WriteAsync("{\"service\":{\"id\":\"s-broken\",\"name\":\"broken-svc\",\"app_id\":\"app-broken-svc\",\"status\":\"UNHEALTHY\",\"messages\":[\"crashloop\"]}}", http.RequestAborted);
          return;
        }
        if (id == "s-slow")
        {
          await http.Response.WriteAsync("{\"service\":{\"id\":\"s-slow\",\"name\":\"slow-svc\",\"app_id\":\"app-slow-svc\",\"status\":\"STARTING\"}}", http.RequestAborted);
          return;
        }
        layaPoll++;
        var status = layaPoll == 1 ? "STARTING" : "HEALTHY";
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          service = new { id = "s1", name = "laya", app_id = "app1", status, latest_deployment_id = "dep1", created_at = "2026-09-30T00:00:00Z" }
        }), http.RequestAborted);
        return;
      }
      if (path.StartsWith("/koyeb/v1/deployments/", StringComparison.Ordinal))
      {
        var id = path["/koyeb/v1/deployments/".Length..];
        if (id == "dep-gpu")
        {
          await http.Response.WriteAsync("{\"deployment\":{\"definition\":{\"regions\":[\"was\"],\"instance_types\":[{\"type\":\"gpu-nvidia-l4\"}],\"scalings\":[{\"min\":0,\"max\":2,\"targets\":[{\"sleep_idle_delay\":{\"value\":450}}]}]}}}", http.RequestAborted);
          return;
        }
        var defNode = storedDef ?? JsonNode.Parse("{\"regions\":[\"fra\"],\"instance_types\":[{\"type\":\"large\"}],\"scalings\":[{\"min\":0,\"max\":2,\"targets\":[{\"sleep_idle_delay\":{\"value\":600}}]}]}")!.AsObject();
        var wrapper = new JsonObject { ["deployment"] = new JsonObject { ["definition"] = defNode.DeepClone() } };
        await http.Response.WriteAsync(wrapper.ToJsonString(), http.RequestAborted);
        return;
      }
      http.Response.StatusCode = 404;
      await http.Response.WriteAsync("{}", http.RequestAborted);
    });
    await server.StartAsync();
    var baseUrl = server.Urls.Single();

    var expected = (await Published.RunJson("model-hosting-vendors.mjs", JsonSerializer.Serialize(new
    {
      vendor = "koyeb",
      baseUrl
    }))).AsObject();
    var expectedWire = recorded.ToArray();

    ResetState();

    static string? NoEnv(string _) => null;
    using var httpClient = CreateManualHttpClient();
    var provider = new KoyebModelHostingProvider(
      httpClient,
      new KoyebConfig(ApiToken: "koyeb-tok", ApiBaseUrl: $"{baseUrl}/koyeb", PollIntervalMs: 1),
      env: NoEnv);

    var spec = new ModelDeploySpec(
      Name: "laya",
      Image: "ghcr.io/acme/laya-serve:0.3.1",
      Port: 8000,
      HealthPath: "/health",
      Accelerator: new ModelAccelerator("cpu"),
      Region: "eu",
      Scaling: new ModelEndpointScaling(0, 2, 600, 4),
      Access: "private",
      Command: ["serve", "--port", "8000"],
      Env: new Dictionary<string, string> { ["LAYA_PRELOAD"] = "1" },
      SecretEnv: new Dictionary<string, string> { ["LAYA_API_KEY"] = "k" },
      ServerEnforcesAuth: true);
    var gpuSpec = spec with
    {
      Name = "laya-gpu",
      Accelerator = new ModelAccelerator("gpu", 40),
      Region = "us",
      Scaling = new ModelEndpointScaling(1, 2, 600)
    };

    var createLogs = new List<string>();
    var updateLogs = new List<string>();
    var deployCreate = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(spec, new ModelDeployOptions(l => createLogs.Add(l)))));
    var deployUpdate = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(spec, new ModelDeployOptions(l => updateLogs.Add(l)))));
    var deployUnhealthy = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(spec with { Name = "broken-svc" })));
    var deployTimeout = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(spec with { Name = "slow-svc" }, new ModelDeployOptions(TimeoutMs: 20))));
    var getFound = await CaptureAsync(async () => (await provider.GetAsync("s1")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var getMissing = await CaptureAsync(async () => (await provider.GetAsync("missing")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var listed = await CaptureAsync(async () => new JsonArray((await provider.ListAsync()).Select(e => (JsonNode?)ModelHostingJson.ToJson(e)).ToArray()));
    var scaled = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.ScaleAsync("s1", new ModelEndpointScaling(0, 4, 900, 8))));
    var scaleMissing = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.ScaleAsync("missing", new ModelEndpointScaling(1, 2, 300))));
    var removed = await CaptureVoidAsync(() => provider.RemoveAsync("s1"));
    var removeMissing = await CaptureVoidAsync(() => provider.RemoveAsync("missing"));
    var auth = await CaptureAsync(async () => JsonSerializer.SerializeToNode(await provider.AuthHeadersAsync("s1")));
    var err400 = await CaptureAsync(async () => (await provider.GetAsync("err-400")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var err500 = await CaptureAsync(async () => (await provider.GetAsync("err-500")) is { } ep ? ModelHostingJson.ToJson(ep) : null);

    var actualWire = recorded.ToArray();

    AssertSecretsMatch("@molecule/api-model-hosting-koyeb", expected["secrets"]!.AsArray());
    Assert.Equal(expected["name"]!.GetValue<string>(), provider.Name);
    AssertJsonEqual(expected["capabilities"], ModelHostingJson.ToJson(provider.Capabilities), "koyeb capabilities");

    AssertJsonEqual(expected["defCpu"], KoyebModelHostingProvider.ToDefinition(spec, "fra", "large"), "defCpu");
    AssertJsonEqual(expected["defGpu"], KoyebModelHostingProvider.ToDefinition(gpuSpec, "was", "large"), "defGpu");
    Assert.Equal(expected["instCpu"]!.GetValue<string>(), KoyebModelHostingProvider.InstanceTypeFor(spec, "large"));
    Assert.Equal(expected["instL4"]!.GetValue<string>(), KoyebModelHostingProvider.InstanceTypeFor(spec with { Accelerator = new ModelAccelerator("gpu", 16) }, "large"));
    Assert.Equal(expected["instA100"]!.GetValue<string>(), KoyebModelHostingProvider.InstanceTypeFor(spec with { Accelerator = new ModelAccelerator("gpu", 40) }, "large"));
    Assert.Equal(expected["instH200"]!.GetValue<string>(), KoyebModelHostingProvider.InstanceTypeFor(spec with { Accelerator = new ModelAccelerator("gpu", 100) }, "large"));
    Assert.Equal(expected["instNamed"]!.GetValue<string>(), KoyebModelHostingProvider.InstanceTypeFor(spec with { Accelerator = new ModelAccelerator("gpu", 16, "gpu-nvidia-rtx-4000-sff-ada") }, "large"));
    AssertJsonEqual(expected["instTooBig"], CaptureSync(() => JsonValue.Create(KoyebModelHostingProvider.InstanceTypeFor(spec with { Accelerator = new ModelAccelerator("gpu", 500) }, "large"))), "instTooBig");

    var statusInputs = new string?[] { "HEALTHY", "PAUSED", "UNHEALTHY", "DELETING", "DELETED", "STARTING", "DEGRADED", "PAUSING", "RESUMING", null };
    var actualStatuses = new JsonArray(statusInputs.Select(s => (JsonNode?)new JsonArray(s is null ? null : JsonValue.Create(s), JsonValue.Create(KoyebModelHostingProvider.StatusOf(s)))).ToArray());
    AssertJsonEqual(expected["statuses"], actualStatuses, "statuses");

    AssertJsonEqual(expected["refusePrivateNoAuth"], await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(spec with { ServerEnforcesAuth = false }))), "refusePrivateNoAuth");
    AssertJsonEqual(expected["missingToken"], await CaptureAsync(async () => (await new KoyebModelHostingProvider(httpClient, new KoyebConfig(ApiBaseUrl: $"{baseUrl}/koyeb"), env: NoEnv).GetAsync("s1")) is { } ep ? ModelHostingJson.ToJson(ep) : null), "missingToken");

    AssertJsonEqual(expected["deployCreate"], deployCreate, "deployCreate");
    AssertJsonEqual(expected["createLogs"], JsonSerializer.SerializeToNode(createLogs), "createLogs");
    AssertJsonEqual(expected["deployUpdate"], deployUpdate, "deployUpdate");
    AssertJsonEqual(expected["updateLogs"], JsonSerializer.SerializeToNode(updateLogs), "updateLogs");
    AssertJsonEqual(expected["deployUnhealthy"], deployUnhealthy, "deployUnhealthy");
    AssertJsonEqual(expected["deployTimeout"], deployTimeout, "deployTimeout");
    AssertJsonEqual(expected["getFound"], getFound, "getFound");
    AssertJsonEqual(expected["getMissing"], getMissing, "getMissing");
    AssertJsonEqual(expected["listed"], listed, "listed");
    AssertJsonEqual(expected["scaled"], scaled, "scaled");
    AssertJsonEqual(expected["scaleMissing"], scaleMissing, "scaleMissing");
    AssertJsonEqual(expected["removed"], removed, "removed");
    AssertJsonEqual(expected["removeMissing"], removeMissing, "removeMissing");
    AssertJsonEqual(expected["auth"], auth, "auth");
    AssertJsonEqual(expected["err400"], err400, "err400");
    AssertJsonEqual(expected["err500"], err500, "err500");

    static bool IsDeterministicKoyebRequest(RecordedRequest r) =>
      !r.RawTarget.Contains("slow-svc", StringComparison.Ordinal) &&
      !r.RawTarget.Contains("s-slow", StringComparison.Ordinal);
    Assert.Contains(expectedWire, r => r.RawTarget.Contains("s-slow", StringComparison.Ordinal));
    Assert.Contains(actualWire, r => r.RawTarget.Contains("s-slow", StringComparison.Ordinal));
    AssertWireMatch(
      expectedWire.Where(IsDeterministicKoyebRequest).ToArray(),
      actualWire.Where(IsDeterministicKoyebRequest).ToArray());
  }

  [Fact]
  public async Task PublishedModalModelHosting()
  {
    var recorded = new ConcurrentQueue<RecordedRequest>();
    var privHealthHits = 0;

    void ResetState()
    {
      recorded.Clear();
      privHealthHits = 0;
    }

    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    builder.Logging.ClearProviders();
    await using var server = builder.Build();
    server.Run(async http =>
    {
      var rawTarget = http.Features.Get<IHttpRequestFeature>()!.RawTarget;
      var path = rawTarget.Split('?')[0];
      using var reader = new StreamReader(http.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync(http.RequestAborted);
      recorded.Enqueue(new RecordedRequest(
        http.Request.Method,
        rawTarget,
        http.Request.Headers.Authorization.FirstOrDefault(),
        http.Request.Headers.ContentType.FirstOrDefault(),
        http.Request.Headers["Modal-Key"].FirstOrDefault(),
        http.Request.Headers["Modal-Secret"].FirstOrDefault(),
        http.Request.Headers["x-modal-host"].FirstOrDefault(),
        body));

      if (path == "/modal-health/health")
      {
        privHealthHits++;
        if (privHealthHits == 1)
        {
          http.Response.StatusCode = 503;
          await http.Response.WriteAsync("warming", http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync("ok", http.RequestAborted);
        return;
      }
      if (path == "/modal-health/pub-health")
      {
        await http.Response.WriteAsync("ok", http.RequestAborted);
        return;
      }
      http.Response.StatusCode = 503;
      await http.Response.WriteAsync("starting", http.RequestAborted);
    });
    await server.StartAsync();
    var baseUrl = server.Urls.Single();

    var expected = (await Published.RunJson("model-hosting-vendors.mjs", JsonSerializer.Serialize(new
    {
      vendor = "modal",
      baseUrl
    }))).AsObject();
    var expectedWire = recorded.ToArray();

    ResetState();

    static string? NoEnv(string _) => null;
    using var httpClient = CreateManualHttpClient(new ModalRoutingHandler(baseUrl));

    var spec = new ModelDeploySpec(
      Name: "kev",
      Image: "ghcr.io/acme/kev-serve:0.8.2",
      Port: 8000,
      HealthPath: "/health",
      Accelerator: new ModelAccelerator("gpu", 16),
      Region: "us",
      Scaling: new ModelEndpointScaling(0, 2, 300, 4),
      Access: "private",
      Command: ["kev-serve", "--port", "8000"],
      Env: new Dictionary<string, string> { ["KEV_PRELOAD"] = "1" },
      SecretEnv: new Dictionary<string, string> { ["LAYA_API_KEY"] = "sk-test", ["SECOND_SECRET"] = "s2" },
      Cpu: 2,
      MemoryMb: 8192,
      ServerEnforcesAuth: true);
    var pubSpec = new ModelDeploySpec(
      Name: "pub-cpu",
      Image: "ghcr.io/acme/cpu:1",
      Port: 8080,
      HealthPath: "/pub-health",
      Accelerator: new ModelAccelerator("cpu"),
      Region: "us-east",
      Scaling: new ModelEndpointScaling(1, 2, 60),
      Access: "public",
      Command: ["serve"]);

    var runs = new JsonArray();
    string? firstTempCwd = null;
    var appListPayload = """
      [
        { "app_id": "ap-1", "description": "kev", "state": "deployed", "created_at": "2026-09-30T00:00:00Z" },
        { "app_id": "ap-2", "description": "old", "state": "stopped" },
        { "app_id": "ap-3", "description": "pub-cpu", "state": "deployed", "created_at": "2026-09-30T01:00:00Z" }
      ]
      """;
    var deployFail = false;
    var stopResult = new ModalRunResult(0, "", "");

    async Task<ModalRunResult> FakeRunner(string bin, string[] args, ModalRunOptions opts, CancellationToken cancel)
    {
      string? capturedSource = null;
      if (args.Length > 0 && args[0] == "deploy" && !string.IsNullOrEmpty(opts.Cwd))
      {
        capturedSource = await File.ReadAllTextAsync(Path.Combine(opts.Cwd, "app.py"), cancel);
        firstTempCwd ??= opts.Cwd;
      }
      var envNode = new JsonObject();
      foreach (var (k, v) in opts.Env) envNode[k] = v;
      runs.Add(new JsonObject
      {
        ["bin"] = bin,
        ["args"] = new JsonArray(args.Select(a => (JsonNode?)JsonValue.Create(a)).ToArray()),
        ["env"] = envNode,
        ["hasTempCwd"] = !string.IsNullOrEmpty(opts.Cwd) && opts.Cwd.Contains("mol-model-hosting-modal-", StringComparison.Ordinal),
        ["capturedSource"] = capturedSource is null ? null : JsonValue.Create(capturedSource)
      });
      if (args.Length > 0 && args[0] == "deploy")
      {
        return deployFail
          ? new ModalRunResult(1, "", "image not found with secret")
          : new ModalRunResult(0, "Deployed", "");
      }
      if (args.Length > 1 && args[0] == "app" && args[1] == "list")
      {
        return new ModalRunResult(0, appListPayload, "");
      }
      if (args.Length > 1 && args[0] == "app" && args[1] == "stop")
      {
        return stopResult;
      }
      return new ModalRunResult(0, "", "");
    }

    var provider = new ModalModelHostingProvider(
      httpClient,
      new ModalConfig(
        TokenId: "ak-id",
        TokenSecret: "as-secret",
        Workspace: "acme",
        Environment: "staging",
        EnvironmentSuffix: "stg",
        ProxyTokenId: "epk-id",
        ProxyTokenSecret: "eps-secret",
        AddPython: "3.12",
        Runner: FakeRunner,
        PollIntervalMs: 1),
      env: NoEnv);

    var privLogs = new List<string>();
    var deployPriv = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(spec, new ModelDeployOptions(l => privLogs.Add(l)))));
    var tempCleaned = firstTempCwd is not null && !Directory.Exists(firstTempCwd);
    var deployPub = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(pubSpec)));
    var listed = await CaptureAsync(async () => new JsonArray((await provider.ListAsync()).Select(e => (JsonNode?)ModelHostingJson.ToJson(e)).ToArray()));
    var getKev = await CaptureAsync(async () => (await provider.GetAsync("kev")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var getMissing = await CaptureAsync(async () => (await provider.GetAsync("missing")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var scaled = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.ScaleAsync("kev", new ModelEndpointScaling(1, 4, 600))));
    var scaleConcurrency = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.ScaleAsync("kev", new ModelEndpointScaling(1, 4, 600, 2))));
    var scaleBadBounds = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.ScaleAsync("kev", new ModelEndpointScaling(5, 2, 600))));
    var scaleMissing = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.ScaleAsync("missing", new ModelEndpointScaling(1, 2, 60))));
    var authPriv = await CaptureAsync(async () => JsonSerializer.SerializeToNode(await provider.AuthHeadersAsync("kev")));
    var authPub = await CaptureAsync(async () => JsonSerializer.SerializeToNode(await provider.AuthHeadersAsync("pub-cpu")));
    var authUnknownNoProxy = await CaptureAsync(async () => JsonSerializer.SerializeToNode(
      await new ModalModelHostingProvider(httpClient, new ModalConfig(TokenId: "ak", TokenSecret: "as", Workspace: "acme", Runner: FakeRunner), env: NoEnv).AuthHeadersAsync("unknown")));
    var removed = await CaptureVoidAsync(() => provider.RemoveAsync("kev"));
    stopResult = new ModalRunResult(1, "", "App already stopped");
    var removeAlreadyStopped = await CaptureVoidAsync(() => provider.RemoveAsync("kev"));
    stopResult = new ModalRunResult(2, "", "permission denied");
    var removeHardError = await CaptureVoidAsync(() => provider.RemoveAsync("kev"));
    stopResult = new ModalRunResult(0, "", "");

    deployFail = true;
    var deployCliErr = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(spec)));
    deployFail = false;

    var deployTimeout = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(pubSpec with { Name = "slow-ep", HealthPath = "/never-healthy" }, new ModelDeployOptions(TimeoutMs: 200))));

    appListPayload = "{not-json";
    var badList = await CaptureAsync(async () => new JsonArray((await provider.ListAsync()).Select(e => (JsonNode?)ModelHostingJson.ToJson(e)).ToArray()));
    appListPayload = "[]";

    var estimateGpuZero = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.EstimateAsync(spec, new ModelExpectedLoad(5000, 200))));
    var estimateGpuWarm = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.EstimateAsync(spec with { Accelerator = new ModelAccelerator("gpu", 20), Scaling = spec.Scaling with { MinInstances = 1 } }, new ModelExpectedLoad(5000, 200))));
    var estimateCpuEu = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.EstimateAsync(pubSpec, new ModelExpectedLoad(5000, 1000))));
    var estimateUnpriced = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.EstimateAsync(spec with { Accelerator = new ModelAccelerator("gpu", 80, "H100") }, new ModelExpectedLoad(1, 1))));

    var actualWire = recorded.ToArray();

    AssertSecretsMatch("@molecule/api-model-hosting-modal", expected["secrets"]!.AsArray());
    Assert.Equal(expected["name"]!.GetValue<string>(), provider.Name);
    Assert.True(provider.SupportsEstimate);
    AssertJsonEqual(expected["capabilities"], ModelHostingJson.ToJson(provider.Capabilities), "modal capabilities");

    var toPythonActual = new JsonArray(
      ModalModelHostingProvider.ToPython(null),
      ModalModelHostingProvider.ToPython(true),
      ModalModelHostingProvider.ToPython(false),
      ModalModelHostingProvider.ToPython(42),
      ModalModelHostingProvider.ToPython(1.5),
      ModalModelHostingProvider.ToPython("a \"b\"\nc"),
      ModalModelHostingProvider.ToPython(new object[] { 1, "x", true }),
      ModalModelHostingProvider.ToPython(new JsonObject { ["a"] = new JsonArray(1, 2), ["b"] = null }));
    AssertJsonEqual(expected["toPythonValues"], toPythonActual, "toPythonValues");

    var gpuChoices = new JsonArray(
      ModalModelHostingProvider.GpuFor(spec with { Accelerator = new ModelAccelerator("cpu") }),
      ModalModelHostingProvider.GpuFor(spec with { Accelerator = new ModelAccelerator("gpu", 16) }),
      ModalModelHostingProvider.GpuFor(spec with { Accelerator = new ModelAccelerator("gpu", 20) }),
      ModalModelHostingProvider.GpuFor(spec with { Accelerator = new ModelAccelerator("gpu", 16, "A10") }));
    AssertJsonEqual(expected["gpuChoices"], gpuChoices, "gpuChoices");
    AssertJsonEqual(expected["gpuTooBig"], CaptureSync(() => JsonValue.Create(ModalModelHostingProvider.GpuFor(spec with { Accelerator = new ModelAccelerator("gpu", 500) }))), "gpuTooBig");

    var urls = new JsonArray(
      ModalModelHostingProvider.EndpointUrl("acme", null, "kev"),
      ModalModelHostingProvider.EndpointUrl("acme", "prod", "kev"),
      ModalModelHostingProvider.EndpointUrl(null, null, "kev"));
    AssertJsonEqual(expected["urls"], urls, "urls");
    AssertJsonEqual(expected["badUrl"], CaptureSync(() => JsonValue.Create(ModalModelHostingProvider.EndpointUrl("bad_ws", null, "kev"))), "badUrl");

    var mults = new JsonArray(
      ModalModelHostingProvider.RegionMultiplier("us"),
      ModalModelHostingProvider.RegionMultiplier("eu"),
      ModalModelHostingProvider.RegionMultiplier("us-east"));
    AssertJsonEqual(expected["multipliers"], mults, "multipliers");

    AssertJsonEqual(expected["fromAppDeployed"], ModalModelHostingProvider.FromAppRow(new ModalAppRow(Description: "kev", State: "deployed", CreatedAt: "2026-09-30T00:00:00Z"), "acme") is { } dep ? ModelHostingJson.ToJson(dep) : null, "fromAppDeployed");
    Assert.Null(ModalModelHostingProvider.FromAppRow(new ModalAppRow(Description: "old", State: "stopped"), "acme"));
    Assert.Null(ModalModelHostingProvider.FromAppRow(new ModalAppRow(State: "deployed"), "acme"));

    Assert.Equal(expected["appSourcePriv"]!.GetValue<string>(), ModalModelHostingProvider.AppSource(spec, addPython: "3.12", startupTimeoutSeconds: 600));
    Assert.Equal(expected["appSourcePub"]!.GetValue<string>(), ModalModelHostingProvider.AppSource(pubSpec, startupTimeoutSeconds: 300));
    AssertJsonEqual(expected["appSourceNoCmd"], CaptureSync(() => JsonValue.Create(ModalModelHostingProvider.AppSource(spec with { Command = null }, startupTimeoutSeconds: 600))), "appSourceNoCmd");
    Assert.Equal(2, ModalModelHostingProvider.ModalSecretEnvironment(spec).Count);

    AssertJsonEqual(expected["missingTokens"], await CaptureAsync(async () => ModelHostingJson.ToJson(await new ModalModelHostingProvider(httpClient, new ModalConfig(Workspace: "acme", Runner: FakeRunner), env: NoEnv).DeployAsync(pubSpec))), "missingTokens");
    AssertJsonEqual(expected["missingWorkspace"], await CaptureAsync(async () => ModelHostingJson.ToJson(await new ModalModelHostingProvider(httpClient, new ModalConfig(TokenId: "ak", TokenSecret: "as", Runner: FakeRunner), env: NoEnv).DeployAsync(pubSpec))), "missingWorkspace");
    AssertJsonEqual(expected["missingProxyTokens"], await CaptureAsync(async () => ModelHostingJson.ToJson(await new ModalModelHostingProvider(httpClient, new ModalConfig(TokenId: "ak", TokenSecret: "as", Workspace: "acme", Runner: FakeRunner), env: NoEnv).DeployAsync(spec))), "missingProxyTokens");

    Assert.True(expected["tempCleaned"]!.GetValue<bool>());
    Assert.True(tempCleaned);
    AssertJsonEqual(expected["runs"], runs, "modal runner invocations");
    AssertJsonEqual(expected["deployPriv"], deployPriv, "deployPriv");
    AssertJsonEqual(expected["privLogs"], JsonSerializer.SerializeToNode(privLogs), "privLogs");
    AssertJsonEqual(expected["deployPub"], deployPub, "deployPub");
    AssertJsonEqual(expected["listed"], listed, "listed");
    AssertJsonEqual(expected["getKev"], getKev, "getKev");
    AssertJsonEqual(expected["getMissing"], getMissing, "getMissing");
    AssertJsonEqual(expected["scaled"], scaled, "scaled");
    AssertJsonEqual(expected["scaleConcurrency"], scaleConcurrency, "scaleConcurrency");
    AssertJsonEqual(expected["scaleBadBounds"], scaleBadBounds, "scaleBadBounds");
    AssertJsonEqual(expected["scaleMissing"], scaleMissing, "scaleMissing");
    AssertJsonEqual(expected["authPriv"], authPriv, "authPriv");
    AssertJsonEqual(expected["authPub"], authPub, "authPub");
    AssertJsonEqual(expected["authUnknownNoProxy"], authUnknownNoProxy, "authUnknownNoProxy");
    AssertJsonEqual(expected["removed"], removed, "removed");
    AssertJsonEqual(expected["removeAlreadyStopped"], removeAlreadyStopped, "removeAlreadyStopped");
    AssertJsonEqual(expected["removeHardError"], removeHardError, "removeHardError");
    AssertJsonEqual(expected["deployCliErr"], deployCliErr, "deployCliErr");
    AssertJsonEqual(expected["deployTimeout"], deployTimeout, "deployTimeout");
    AssertJsonEqual(expected["badList"], badList, "badList");
    AssertJsonEqual(expected["estimateGpuZero"], estimateGpuZero, "estimateGpuZero");
    AssertJsonEqual(expected["estimateGpuWarm"], estimateGpuWarm, "estimateGpuWarm");
    AssertJsonEqual(expected["estimateCpuEu"], estimateCpuEu, "estimateCpuEu");
    AssertJsonEqual(expected["estimateUnpriced"], estimateUnpriced, "estimateUnpriced");

    static bool IsDeterministicModalRequest(RecordedRequest r) =>
      r.RawTarget != "/modal-health/never-healthy";
    Assert.Contains(expectedWire, r => r.RawTarget == "/modal-health/never-healthy");
    Assert.Contains(actualWire, r => r.RawTarget == "/modal-health/never-healthy");
    AssertWireMatch(
      expectedWire.Where(IsDeterministicModalRequest).ToArray(),
      actualWire.Where(IsDeterministicModalRequest).ToArray());
  }

  [Fact]
  public async Task PublishedRunPodModelHosting()
  {
    var recorded = new ConcurrentQueue<RecordedRequest>();
    var templateExists = false;
    var endpointExists = false;
    var ep1HealthHits = 0;

    void ResetState()
    {
      recorded.Clear();
      templateExists = false;
      endpointExists = false;
      ep1HealthHits = 0;
    }

    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    builder.Logging.ClearProviders();
    await using var server = builder.Build();
    server.Run(async http =>
    {
      var rawTarget = http.Features.Get<IHttpRequestFeature>()!.RawTarget;
      var path = rawTarget.Split('?')[0];
      using var reader = new StreamReader(http.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync(http.RequestAborted);
      recorded.Enqueue(new RecordedRequest(
        http.Request.Method,
        rawTarget,
        http.Request.Headers.Authorization.FirstOrDefault(),
        http.Request.Headers.ContentType.FirstOrDefault(),
        null,
        null,
        null,
        body));

      if (path == "/runpod-ep/ep1/ping")
      {
        ep1HealthHits++;
        if (ep1HealthHits == 1)
        {
          http.Response.StatusCode = 503;
          await http.Response.WriteAsync("no workers available", http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync("pong", http.RequestAborted);
        return;
      }
      if (path == "/runpod-ep/slow-ep/never-healthy")
      {
        http.Response.StatusCode = 503;
        await http.Response.WriteAsync("no workers", http.RequestAborted);
        return;
      }

      http.Response.ContentType = "application/json";

      if (path == "/runpod-rest/templates" && http.Request.Method == "GET")
      {
        await http.Response.WriteAsync(templateExists ? "[{\"id\":\"tpl1\",\"name\":\"jeff-template\"}]" : "[]", http.RequestAborted);
        return;
      }
      if (path == "/runpod-rest/templates" && http.Request.Method == "POST")
      {
        var reqObj = JsonNode.Parse(body)!.AsObject();
        var name = reqObj["name"]!.GetValue<string>();
        if (name == "jeff-template") templateExists = true;
        var id = name == "jeff-template" ? "tpl1" : $"tpl-{name}";
        await http.Response.WriteAsync(JsonSerializer.Serialize(new { id, name }), http.RequestAborted);
        return;
      }
      if (path.StartsWith("/runpod-rest/templates/", StringComparison.Ordinal))
      {
        if (http.Request.Method == "DELETE")
        {
          http.Response.StatusCode = 204;
          return;
        }
        var id = path["/runpod-rest/templates/".Length..];
        await http.Response.WriteAsync(JsonSerializer.Serialize(new { id }), http.RequestAborted);
        return;
      }
      if (path == "/runpod-rest/endpoints" && http.Request.Method == "GET")
      {
        if (!endpointExists)
        {
          await http.Response.WriteAsync("[]", http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync(JsonSerializer.Serialize(new[]
        {
          new
          {
            id = "ep1",
            name = "jeff",
            templateId = "tpl1",
            workersMin = 0,
            workersMax = 2,
            idleTimeout = 60,
            gpuTypeIds = new[] { "AMPERE_16" },
            dataCenterIds = new[] { "US" },
            createdAt = "2026-09-30T00:00:00Z"
          }
        }), http.RequestAborted);
        return;
      }
      if (path.StartsWith("/runpod-rest/endpoints/", StringComparison.Ordinal))
      {
        var id = path["/runpod-rest/endpoints/".Length..];
        if (http.Request.Method == "DELETE")
        {
          http.Response.StatusCode = 204;
          return;
        }
        if (id == "missing")
        {
          http.Response.StatusCode = 404;
          await http.Response.WriteAsync("{}", http.RequestAborted);
          return;
        }
        if (id == "err-500")
        {
          http.Response.StatusCode = 500;
          await http.Response.WriteAsync("boom", http.RequestAborted);
          return;
        }
        if (id == "err-nonjson")
        {
          http.Response.ContentType = "text/plain";
          await http.Response.WriteAsync("not-json-at-all", http.RequestAborted);
          return;
        }
        if (http.Request.Method == "PATCH")
        {
          var patch = JsonNode.Parse(body)!.AsObject();
          var wMin = patch["workersMin"] is JsonValue mn && mn.TryGetValue<int>(out var minV) ? minV : 0;
          var wMax = patch["workersMax"] is JsonValue mx && mx.TryGetValue<int>(out var maxV) ? maxV : 2;
          var idle = patch["idleTimeout"] is JsonValue it && it.TryGetValue<int>(out var itV) ? itV : 60;
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            id,
            name = "jeff",
            templateId = "tpl1",
            workersMin = wMin,
            workersMax = wMax,
            idleTimeout = idle,
            gpuTypeIds = new[] { "AMPERE_16" },
            dataCenterIds = new[] { "US" }
          }), http.RequestAborted);
          return;
        }
        if (id == "ep-zero")
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            id = "ep-zero",
            name = "jeff-zero",
            templateId = "tpl-z",
            workersMin = 0,
            workersMax = 1,
            idleTimeout = 30,
            gpuTypeIds = new[] { "ADA_24" },
            dataCenterIds = new[] { "EU" },
            workers = Array.Empty<object>()
          }), http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          id = "ep1",
          name = "jeff",
          templateId = "tpl1",
          workersMin = 0,
          workersMax = 2,
          idleTimeout = 60,
          gpuTypeIds = new[] { "AMPERE_16" },
          dataCenterIds = new[] { "US" },
          createdAt = "2026-09-30T00:00:00Z",
          workers = new[] { new { id = "w1" } }
        }), http.RequestAborted);
        return;
      }
      if (path == "/runpod-graphql")
      {
        var q = JsonNode.Parse(body)!["query"]!.GetValue<string>();
        if (q.Contains("\"slow-ep\"", StringComparison.Ordinal))
        {
          await http.Response.WriteAsync("{\"data\":{\"saveEndpoint\":{\"id\":\"slow-ep\",\"name\":\"slow-ep\"}}}", http.RequestAborted);
          return;
        }
        endpointExists = true;
        await http.Response.WriteAsync("{\"data\":{\"saveEndpoint\":{\"id\":\"ep1\",\"name\":\"jeff\"}}}", http.RequestAborted);
        return;
      }
      if (path == "/runpod-graphql-err")
      {
        await http.Response.WriteAsync("{\"errors\":[{\"message\":\"quota exceeded\"}]}", http.RequestAborted);
        return;
      }
      http.Response.StatusCode = 404;
      await http.Response.WriteAsync("{}", http.RequestAborted);
    });
    await server.StartAsync();
    var baseUrl = server.Urls.Single();

    var expected = (await Published.RunJson("model-hosting-vendors.mjs", JsonSerializer.Serialize(new
    {
      vendor = "runpod",
      baseUrl
    }))).AsObject();
    var expectedWire = recorded.ToArray();

    ResetState();

    static string? NoEnv(string _) => null;
    using var httpClient = CreateManualHttpClient();
    var provider = new RunPodModelHostingProvider(
      httpClient,
      new RunPodConfig(
        ApiKey: "rpa-secret-key",
        RestBaseUrl: $"{baseUrl}/runpod-rest",
        GraphQlUrl: $"{baseUrl}/runpod-graphql",
        EndpointUrlTemplate: $"{baseUrl}/runpod-ep/{{id}}",
        PollIntervalMs: 800),
      env: NoEnv);

    var spec = new ModelDeploySpec(
      Name: "jeff",
      Image: "ghcr.io/acme/jeff-serve:0.8b",
      Port: 8000,
      HealthPath: "/ping",
      Accelerator: new ModelAccelerator("gpu", 16),
      Region: "us",
      Scaling: new ModelEndpointScaling(0, 2, 60, 3),
      Access: "private",
      Command: ["python", "server.py"],
      Env: new Dictionary<string, string> { ["JEFF_CHECKPOINT"] = "checkpoints/jeff-0.8b" },
      SecretEnv: new Dictionary<string, string> { ["MODEL_SECRET"] = "s1" });

    var createLogs = new List<string>();
    var updateLogs = new List<string>();
    var deployCreate = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(spec, new ModelDeployOptions(l => createLogs.Add(l)))));
    var deployUpdate = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(spec with { Region = "eu" }, new ModelDeployOptions(l => updateLogs.Add(l)))));
    var deployTimeout = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(spec with { Name = "slow-ep", HealthPath = "/never-healthy" }, new ModelDeployOptions(TimeoutMs: 500))));
    var getReady = await CaptureAsync(async () => (await provider.GetAsync("ep1")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var getZero = await CaptureAsync(async () => (await provider.GetAsync("ep-zero")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var getMissing = await CaptureAsync(async () => (await provider.GetAsync("missing")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var listed = await CaptureAsync(async () => new JsonArray((await provider.ListAsync()).Select(e => (JsonNode?)ModelHostingJson.ToJson(e)).ToArray()));
    var scaled = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.ScaleAsync("ep1", new ModelEndpointScaling(1, 4, 9999, 6))));
    var scaleMissing = await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.ScaleAsync("missing", new ModelEndpointScaling(1, 2, 60))));
    var removed = await CaptureVoidAsync(() => provider.RemoveAsync("ep1"));
    var removeMissing = await CaptureVoidAsync(() => provider.RemoveAsync("missing"));
    var auth = await CaptureAsync(async () => JsonSerializer.SerializeToNode(await provider.AuthHeadersAsync("ep1")));
    var errRest500 = await CaptureAsync(async () => (await provider.GetAsync("err-500")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var errNonJson = await CaptureAsync(async () => (await provider.GetAsync("err-nonjson")) is { } ep ? ModelHostingJson.ToJson(ep) : null);
    var errGraphql = await CaptureAsync(async () => ModelHostingJson.ToJson(
      await new RunPodModelHostingProvider(
        httpClient,
        new RunPodConfig(
          ApiKey: "rpa-secret-key",
          RestBaseUrl: $"{baseUrl}/runpod-rest",
          GraphQlUrl: $"{baseUrl}/runpod-graphql-err",
          EndpointUrlTemplate: $"{baseUrl}/runpod-ep/{{id}}",
          PollIntervalMs: 1),
        env: NoEnv).DeployAsync(spec with { Name = "gql-fail" })));

    var actualWire = recorded.ToArray();

    AssertSecretsMatch("@molecule/api-model-hosting-runpod", expected["secrets"]!.AsArray());
    Assert.Equal(expected["name"]!.GetValue<string>(), provider.Name);
    AssertJsonEqual(expected["capabilities"], ModelHostingJson.ToJson(provider.Capabilities), "runpod capabilities");

    var gqlLiteral = RunPodClient.ToGraphQlLiteral(new JsonObject
    {
      ["name"] = "a \"b\"",
      ["workersMin"] = 0,
      ["flag"] = true,
      ["empty"] = null,
      ["arr"] = new JsonArray(1, "x"),
      ["nested"] = new JsonObject { ["k"] = "v" }
    });
    Assert.Equal(expected["gqlLiteral"]!.GetValue<string>(), gqlLiteral);
    AssertJsonEqual(expected["gqlBadKey"], CaptureSync(() => JsonValue.Create(RunPodClient.ToGraphQlLiteral(new JsonObject { ["bad-key"] = 1 }))), "gqlBadKey");

    var gpuIds = new JsonArray(
      RunPodModelHostingProvider.GpuIdsFor(spec),
      RunPodModelHostingProvider.GpuIdsFor(spec with { Accelerator = new ModelAccelerator("gpu", 20) }),
      RunPodModelHostingProvider.GpuIdsFor(spec with { Accelerator = new ModelAccelerator("gpu", 48) }),
      RunPodModelHostingProvider.GpuIdsFor(spec with { Accelerator = new ModelAccelerator("gpu", 80) }),
      RunPodModelHostingProvider.GpuIdsFor(spec with { Accelerator = new ModelAccelerator("gpu", 16, "ADA_24") }));
    AssertJsonEqual(expected["gpuIds"], gpuIds, "gpuIds");
    AssertJsonEqual(expected["gpuCpuErr"], CaptureSync(() => JsonValue.Create(RunPodModelHostingProvider.GpuIdsFor(spec with { Accelerator = new ModelAccelerator("cpu") }))), "gpuCpuErr");
    AssertJsonEqual(expected["gpuTooBig"], CaptureSync(() => JsonValue.Create(RunPodModelHostingProvider.GpuIdsFor(spec with { Accelerator = new ModelAccelerator("gpu", 500) }))), "gpuTooBig");

    AssertJsonEqual(expected["templateBody"], RunPodModelHostingProvider.ToTemplate(spec, 20), "templateBody");
    AssertJsonEqual(expected["templateNoCmd"], RunPodModelHostingProvider.ToTemplate(spec with { Command = null }, 30), "templateNoCmd");

    AssertJsonEqual(expected["refuseCpu"], await CaptureAsync(async () => ModelHostingJson.ToJson(await provider.DeployAsync(spec with { Accelerator = new ModelAccelerator("cpu") }))), "refuseCpu");
    AssertJsonEqual(expected["missingKey"], await CaptureAsync(async () => JsonSerializer.SerializeToNode(await new RunPodModelHostingProvider(httpClient, new RunPodConfig(RestBaseUrl: $"{baseUrl}/runpod-rest"), env: NoEnv).AuthHeadersAsync("ep1"))), "missingKey");

    AssertJsonEqual(expected["deployCreate"], deployCreate, "deployCreate");
    AssertJsonEqual(expected["createLogs"], JsonSerializer.SerializeToNode(createLogs), "createLogs");
    AssertJsonEqual(expected["deployUpdate"], deployUpdate, "deployUpdate");
    AssertJsonEqual(expected["updateLogs"], JsonSerializer.SerializeToNode(updateLogs), "updateLogs");
    AssertJsonEqual(expected["deployTimeout"], deployTimeout, "deployTimeout");
    AssertJsonEqual(expected["getReady"], getReady, "getReady");
    AssertJsonEqual(expected["getZero"], getZero, "getZero");
    AssertJsonEqual(expected["getMissing"], getMissing, "getMissing");
    AssertJsonEqual(expected["listed"], listed, "listed");
    AssertJsonEqual(expected["scaled"], scaled, "scaled");
    AssertJsonEqual(expected["scaleMissing"], scaleMissing, "scaleMissing");
    AssertJsonEqual(expected["removed"], removed, "removed");
    AssertJsonEqual(expected["removeMissing"], removeMissing, "removeMissing");
    AssertJsonEqual(expected["auth"], auth, "auth");
    AssertJsonEqual(expected["errRest500"], errRest500, "errRest500");
    AssertJsonEqual(expected["errNonJson"], errNonJson, "errNonJson");
    AssertJsonEqual(expected["errGraphql"], errGraphql, "errGraphql");

    static bool IsDeterministicRunPodRequest(RecordedRequest r) =>
      r.RawTarget != "/runpod-ep/slow-ep/never-healthy";
    Assert.Contains(expectedWire, r => r.RawTarget == "/runpod-ep/slow-ep/never-healthy");
    Assert.Contains(actualWire, r => r.RawTarget == "/runpod-ep/slow-ep/never-healthy");
    AssertWireMatch(
      expectedWire.Where(IsDeterministicRunPodRequest).ToArray(),
      actualWire.Where(IsDeterministicRunPodRequest).ToArray());
  }
}
