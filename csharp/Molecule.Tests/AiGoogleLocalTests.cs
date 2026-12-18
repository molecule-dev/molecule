using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Xunit;

namespace Molecule.Tests;

public sealed class AiGoogleLocalTests
{
  private static IConfiguration Config(Dictionary<string, string?>? values = null) =>
    new ConfigurationBuilder().AddInMemoryCollection(values ?? new Dictionary<string, string?>()).Build();

  private static async Task<(WebApplication App, string Url)> StartStubAsync(
    Func<HttpContext, string, Task> handler)
  {
    var builder = WebApplication.CreateBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    var app = builder.Build();
    app.Run(async ctx =>
    {
      using var reader = new StreamReader(ctx.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync();
      await handler(ctx, body);
    });
    await app.StartAsync();
    var url = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
    return (app, url);
  }

  private static async Task<JsonArray> CollectAsync(IAsyncEnumerable<JsonObject> stream, bool dropKeepAlive = false)
  {
    var arr = new JsonArray();
    await foreach (var evt in stream)
    {
      if (dropKeepAlive && evt["type"]?.GetValue<string>() == "keep_alive") continue;
      arr.Add(evt.DeepClone());
    }
    return arr;
  }

  private static void NormalizeEndpoints(JsonArray events)
  {
    foreach (var node in events)
    {
      if (node is JsonObject obj && obj["provider"] is JsonObject prov && prov["endpoint"] != null)
        prov["endpoint"] = "<BASE_URL>";
    }
  }

  private sealed class ScriptedChatProvider(string name, Func<JsonObject, IAsyncEnumerable<JsonObject>> fn) : IChatProvider
  {
    public string Name => name;
    public IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, CancellationToken cancel = default) => fn(options);
  }

  private static async IAsyncEnumerable<JsonObject> YieldEvents(
    IEnumerable<JsonObject> items,
    [EnumeratorCancellation] CancellationToken cancel = default)
  {
    _ = cancel;
    await Task.Yield();
    foreach (var item in items) yield return item;
  }

  private sealed class StubBergamotEngine(Func<BergamotRequest, Task<string[]>> fn) : IBergamotEngine
  {
    public Task<string[]> TranslateAsync(BergamotRequest request, CancellationToken cancel = default) => fn(request);
  }

  [Fact]
  public async Task GoogleAiMatchesPublishedContract()
  {
    var expected = await Published.RunJson("ai-google-local.mjs", "{\"mode\":\"google\"}");

    using var http = new HttpClient();
    var missingEx = Assert.Throws<InvalidOperationException>(() => GoogleAiProvider.Create(http, config: Config()));
    Assert.Equal(expected["missingKeyErr"]!["message"]!.GetValue<string>(), missingEx.Message);

    var recorded = new List<(string Path, string? ApiKey, bool HasRequestId, JsonNode? Body)>();
    var rateLimitCalls = 0;
    var overloadedCalls = 0;

    var (app, url) = await StartStubAsync(async (ctx, body) =>
    {
      var path = (ctx.Request.Path.Value ?? "") + ctx.Request.QueryString.Value;
      var parsed = string.IsNullOrEmpty(body) ? null : JsonNode.Parse(body);
      recorded.Add((
        path,
        ctx.Request.Headers["X-Goog-Api-Key"].FirstOrDefault(),
        ctx.Request.Headers.ContainsKey("X-Mol-Request-Id"),
        parsed));

      if (path.Contains("gemini-3-pro:generateContent", StringComparison.Ordinal))
      {
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync(
          "{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Thinking step\",\"thought\":true},{\"toolCall\":{\"toolType\":\"GOOGLE_SEARCH_WEB\",\"args\":{\"queries\":[\"q1\",\"q2\"]}}},{\"text\":\"Final answer\"},{\"functionCall\":{\"name\":\"lookup\",\"args\":{\"q\":\"abc\"}},\"thoughtSignature\":\"sigOK==\"}]},\"groundingMetadata\":{\"webSearchQueries\":[\"q1\",\"q2\",\"q3\"]}}],\"usageMetadata\":{\"promptTokenCount\":100,\"cachedContentTokenCount\":25,\"candidatesTokenCount\":40,\"thoughtsTokenCount\":10}}");
        return;
      }
      if (path.Contains("gemini-2.0-flash:generateContent", StringComparison.Ordinal))
      {
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync(
          "{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Old model ok\"}]}}],\"usageMetadata\":{\"promptTokenCount\":10,\"candidatesTokenCount\":5}}");
        return;
      }
      if (path.Contains("gemini-3-pro:streamGenerateContent", StringComparison.Ordinal))
      {
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "text/event-stream";
        ctx.Response.Headers["x-request-id"] = "trace-g-1";
        await ctx.Response.WriteAsync(
          "data: {\"modelVersion\":\"gemini-3-pro-001\",\"responseId\":\"resp-g-1\",\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Plan\",\"thought\":true}]}}]}\n\n" +
          "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Hello \"}]}}],\"usageMetadata\":{\"promptTokenCount\":50,\"cachedContentTokenCount\":10,\"candidatesTokenCount\":5,\"thoughtsTokenCount\":3}}\n\n" +
          "data: {\"candidates\":[{\"content\":{\"parts\":[{\"functionCall\":{\"name\":\"lookup\",\"args\":{\"q\":\"abc\"}},\"thoughtSignature\":\"sigABC==\"}]}}],\"usageMetadata\":{\"promptTokenCount\":50,\"cachedContentTokenCount\":10,\"candidatesTokenCount\":12,\"thoughtsTokenCount\":3}}\n\n");
        return;
      }
      if (path.Contains("rate-limit-model:generateContent", StringComparison.Ordinal))
      {
        rateLimitCalls++;
        if (rateLimitCalls == 1)
        {
          ctx.Response.StatusCode = 429;
          ctx.Response.Headers["Retry-After"] = "0";
          ctx.Response.ContentType = "application/json";
          await ctx.Response.WriteAsync("{\"error\":{\"status\":\"RESOURCE_EXHAUSTED\",\"message\":\"Quota exceeded\"}}");
          return;
        }
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync(
          "{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Recovered\"}]}}],\"usageMetadata\":{\"promptTokenCount\":5,\"candidatesTokenCount\":2}}");
        return;
      }
      if (path.Contains("err-400-ctx:generateContent", StringComparison.Ordinal))
      {
        ctx.Response.StatusCode = 400;
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync("{\"error\":{\"message\":\"The input token count exceeds the maximum allowed.\"}}");
        return;
      }
      if (path.Contains("err-400-bad:generateContent", StringComparison.Ordinal))
      {
        ctx.Response.StatusCode = 400;
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync("{\"error\":{\"message\":\"Invalid tool declaration schema.\"}}");
        return;
      }
      if (path.Contains("err-401:generateContent", StringComparison.Ordinal))
      {
        ctx.Response.StatusCode = 401;
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync("{\"error\":{\"message\":\"API key not valid.\"}}");
        return;
      }
      if (path.Contains("err-503:generateContent", StringComparison.Ordinal))
      {
        overloadedCalls++;
        ctx.Response.StatusCode = 503;
        ctx.Response.Headers["Retry-After"] = "0";
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync("{\"error\":{\"status\":\"UNAVAILABLE\",\"message\":\"Backend overloaded\"}}");
        return;
      }
      if (path.Contains("err-stream:streamGenerateContent", StringComparison.Ordinal))
      {
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "text/event-stream";
        await ctx.Response.WriteAsync(
          "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Part\"}]}}]}\n\n" +
          "data: {\"error\":{\"status\":\"UNAVAILABLE\",\"code\":503,\"message\":\"overloaded mid-stream\"}}\n\n");
        return;
      }
      ctx.Response.StatusCode = 404;
      await ctx.Response.WriteAsync("{}");
    });
    await using var _ = app;

    var rateLimits = new List<AiRateLimitEvent>();
    var ai = GoogleAiProvider.Create(
      http,
      new GoogleAiOptions(
        ApiKey: "g-test-key",
        BaseUrl: url,
        OnRateLimit: ev => rateLimits.Add(ev),
        Delay: (_, _) => Task.CompletedTask,
        Jitter: () => 0));
    Assert.Equal(expected["name"]!.GetValue<string>(), ai.Name);

    var nonStreamEvents = await CollectAsync(ai.ChatAsync(JsonNode.Parse(
      "{\"model\":\"gemini-3-pro\",\"system\":\"Sys top\",\"messages\":[" +
      "{\"role\":\"system\",\"content\":\"Sys inline\"}," +
      "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"Hi\"},{\"type\":\"image\",\"mediaType\":\"image/png\",\"data\":\"AQID\"}]}," +
      "{\"role\":\"assistant\",\"content\":[{\"type\":\"tool_use\",\"id\":\"tu_1\",\"name\":\"lookup\",\"input\":{\"q\":\"x\"},\"signature\":\"validSig==\"},{\"type\":\"tool_use\",\"id\":\"tu_2\",\"name\":\"foreign\",\"input\":{\"a\":1},\"signature\":\"invalid sig!\"}]}," +
      "{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"tu_1\",\"content\":\"ok\"},{\"type\":\"tool_result\",\"tool_use_id\":\"tu_2\",\"content\":{\"ok\":true}}]}" +
      "],\"tools\":[{\"name\":\"lookup\",\"description\":\"Lookup\",\"parameters\":{\"type\":\"object\"}}]," +
      "\"serverTools\":[{\"type\":\"google_search\"}],\"toolChoice\":{\"type\":\"tool\",\"name\":\"lookup\"}," +
      "\"thinking\":{\"effort\":\"high\"},\"temperature\":0.2,\"maxTokens\":1024," +
      "\"extraBody\":{\"safetySettings\":[{\"category\":\"HARM\"}],\"generationConfig\":{\"topP\":0.9}},\"stream\":false}")!.AsObject()));

    var reqNonStream = recorded[^1];
    Assert.Equal(expected["reqNonStream"]!["path"]!.GetValue<string>(), reqNonStream.Path);
    Assert.Equal(expected["reqNonStream"]!["apiKey"]!.GetValue<string>(), reqNonStream.ApiKey);
    Assert.Equal(expected["reqNonStream"]!["hasRequestId"]!.GetValue<bool>(), reqNonStream.HasRequestId);
    Assert.True(JsonNode.DeepEquals(expected["reqNonStream"]!["body"], reqNonStream.Body), $"expected {expected["reqNonStream"]!["body"]} got {reqNonStream.Body}");
    Assert.True(JsonNode.DeepEquals(expected["nonStreamEvents"], nonStreamEvents), $"expected {expected["nonStreamEvents"]} got {nonStreamEvents}");

    await CollectAsync(ai.ChatAsync(JsonNode.Parse(
      "{\"model\":\"gemini-2.0-flash\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"thinking\":{\"budgetTokens\":2048},\"stream\":false}")!.AsObject()));
    var reqOld = recorded[^1].Body as JsonObject;
    Assert.Equal(expected["reqOldModelHasThinking"]!.GetValue<bool>(), (reqOld?["generationConfig"] as JsonObject)?["thinkingConfig"] != null);

    var streamEvents = await CollectAsync(ai.ChatAsync(JsonNode.Parse(
      "{\"model\":\"gemini-3-pro\",\"messages\":[{\"role\":\"user\",\"content\":\"stream\"}],\"requestId\":\"req-goog-1\",\"stream\":true}")!.AsObject()), dropKeepAlive: true);
    NormalizeEndpoints(streamEvents);
    Assert.True(JsonNode.DeepEquals(expected["streamEvents"], streamEvents), $"expected {expected["streamEvents"]} got {streamEvents}");

    var retryEvents = await CollectAsync(ai.ChatAsync(JsonNode.Parse(
      "{\"model\":\"rate-limit-model\",\"messages\":[{\"role\":\"user\",\"content\":\"retry\"}],\"stream\":false}")!.AsObject()));
    Assert.True(JsonNode.DeepEquals(expected["retryEvents"], retryEvents));
    Assert.Equal(expected["rateLimitCount"]!.GetValue<int>(), rateLimitCalls);
    Assert.NotEmpty(rateLimits);
    var rlExp = expected["rateLimitsFirst"]!;
    Assert.Equal(rlExp["provider"]!.GetValue<string>(), rateLimits[0].Provider);
    Assert.Equal(rlExp["model"]!.GetValue<string>(), rateLimits[0].Model);
    Assert.Equal(rlExp["status"]!.GetValue<int>(), rateLimits[0].Status);
    Assert.Equal(rlExp["attempt"]!.GetValue<int>(), rateLimits[0].Attempt);
    Assert.Equal(rlExp["willRetry"]!.GetValue<bool>(), rateLimits[0].WillRetry);
    Assert.Equal(rlExp["retryAfterSeconds"]!.GetValue<int>(), rateLimits[0].RetryAfterSeconds);
    Assert.Equal(rlExp["upstreamError"]!["type"]!.GetValue<string>(), rateLimits[0].UpstreamError?.Type);
    Assert.Equal(rlExp["upstreamError"]!["message"]!.GetValue<string>(), rateLimits[0].UpstreamError?.Message);

    Assert.True(JsonNode.DeepEquals(expected["err400Ctx"], await CollectAsync(ai.ChatAsync(JsonNode.Parse("{\"model\":\"err-400-ctx\",\"messages\":[{\"role\":\"user\",\"content\":\"x\"}],\"stream\":false}")!.AsObject()))));
    Assert.True(JsonNode.DeepEquals(expected["err400Bad"], await CollectAsync(ai.ChatAsync(JsonNode.Parse("{\"model\":\"err-400-bad\",\"messages\":[{\"role\":\"user\",\"content\":\"x\"}],\"stream\":false}")!.AsObject()))));
    Assert.True(JsonNode.DeepEquals(expected["err401"], await CollectAsync(ai.ChatAsync(JsonNode.Parse("{\"model\":\"err-401\",\"messages\":[{\"role\":\"user\",\"content\":\"x\"}],\"stream\":false}")!.AsObject()))));
    Assert.True(JsonNode.DeepEquals(expected["err503"], await CollectAsync(ai.ChatAsync(JsonNode.Parse("{\"model\":\"err-503\",\"messages\":[{\"role\":\"user\",\"content\":\"x\"}],\"stream\":false}")!.AsObject()))));
    Assert.Equal(expected["overloadedCalls"]!.GetValue<int>(), overloadedCalls);
    Assert.True(JsonNode.DeepEquals(expected["errMidStream"], await CollectAsync(ai.ChatAsync(JsonNode.Parse("{\"model\":\"err-stream\",\"messages\":[{\"role\":\"user\",\"content\":\"x\"}],\"stream\":true}")!.AsObject()), dropKeepAlive: true)));
  }

  [Fact]
  public async Task GoogleAiDefaultModelAndThinkingAllowList()
  {
    // gemini-helium carries no version number, so the version-based allow-list does not reach it on
    // its own: without its explicit alternative the effort level was silently never sent (2026-12-18).
    // A pre-thinking id must still send none — the provider refuses the block there.
    using var http = new HttpClient();
    var recorded = new List<(string Path, JsonNode? Body)>();
    var (app, url) = await StartStubAsync(async (ctx, body) =>
    {
      recorded.Add(((ctx.Request.Path.Value ?? "") + ctx.Request.QueryString.Value, string.IsNullOrEmpty(body) ? null : JsonNode.Parse(body)));
      ctx.Response.ContentType = "application/json";
      await ctx.Response.WriteAsync(
        "{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"ok\"}]}}],\"usageMetadata\":{\"promptTokenCount\":5,\"candidatesTokenCount\":1}}");
    });
    await using var _ = app;

    var ai = GoogleAiProvider.Create(
      http,
      new GoogleAiOptions(ApiKey: "g-test-key", BaseUrl: url, Delay: (_, _) => Task.CompletedTask, Jitter: () => 0),
      Config());
    const string thinking = ",\"thinking\":{\"effort\":\"minimal\",\"budgetTokens\":8000},\"stream\":false";
    await CollectAsync(ai.ChatAsync(JsonNode.Parse(
      "{\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]" + thinking + "}")!.AsObject()));
    await CollectAsync(ai.ChatAsync(JsonNode.Parse(
      "{\"model\":\"gemini-2.0-flash\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]" + thinking + "}")!.AsObject()));

    Assert.Equal(2, recorded.Count);
    Assert.EndsWith("models/gemini-helium:generateContent", recorded[0].Path);
    var heliumConfig = Assert.IsType<JsonObject>(recorded[0].Body!["generationConfig"]);
    Assert.Equal("minimal", heliumConfig["thinkingConfig"]!["thinkingLevel"]!.GetValue<string>());
    Assert.EndsWith("models/gemini-2.0-flash:generateContent", recorded[1].Path);
    Assert.Null(recorded[1].Body!["generationConfig"]?["thinkingConfig"]);
  }

  [Fact]
  public async Task LocalAiMatchesPublishedContract()
  {
    var expected = await Published.RunJson("ai-google-local.mjs", "{\"mode\":\"local\"}");

    var recorded = new List<(string Path, string? Auth, bool HasRequestId, JsonNode? Body)>();
    var retryHits = 0;

    var (app, url) = await StartStubAsync(async (ctx, body) =>
    {
      var parsed = string.IsNullOrEmpty(body) ? null : JsonNode.Parse(body);
      recorded.Add((
        ctx.Request.Path.Value ?? "",
        ctx.Request.Headers.Authorization.FirstOrDefault(),
        ctx.Request.Headers.ContainsKey("X-Mol-Request-Id"),
        parsed));
      var m = parsed?["model"]?.GetValue<string>();
      if (m == "non-stream-model")
      {
        ctx.Response.Headers["x-request-id"] = "loc-trace-1";
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync(
          "{\"id\":\"cmpl-1\",\"model\":\"non-stream-model\",\"choices\":[{\"message\":{\"role\":\"assistant\",\"reasoning_content\":\"deliberating\",\"content\":\"Answer text\",\"tool_calls\":[{\"id\":\"tc_1\",\"type\":\"function\",\"function\":{\"name\":\"calc\",\"arguments\":\"{\\\"x\\\":7}\"}}]}}],\"usage\":{\"prompt_tokens\":80,\"prompt_tokens_details\":{\"cached_tokens\":20},\"completion_tokens\":30,\"completion_tokens_details\":{\"reasoning_tokens\":8}}}");
        return;
      }
      if (m == "stream-model")
      {
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "text/event-stream";
        ctx.Response.Headers["x-request-id"] = "loc-trace-2";
        await ctx.Response.WriteAsync(
          "data: {\"id\":\"cmpl-s1\",\"model\":\"stream-model\",\"choices\":[{\"delta\":{\"reasoning_content\":\"step1\"}}]}\n\n" +
          "data: {\"choices\":[{\"delta\":{\"content\":\"Hi!\"}}]}\n\n" +
          "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"calc\",\"arguments\":\"{\\\"x\\\":\"}}]}}]}\n\n" +
          "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"9}\"}}]}}]}\n\n" +
          "data: {\"usage\":{\"prompt_tokens\":40,\"prompt_tokens_details\":{\"cached_tokens\":10},\"completion_tokens\":15,\"completion_tokens_details\":{\"reasoning_tokens\":4}}}\n\n" +
          "data: [DONE]\n\n");
        return;
      }
      if (m == "retry-model")
      {
        retryHits++;
        if (retryHits == 1)
        {
          ctx.Response.StatusCode = 429;
          ctx.Response.Headers["Retry-After"] = "0";
          ctx.Response.ContentType = "application/json";
          await ctx.Response.WriteAsync("{\"error\":{\"message\":\"busy\"}}");
          return;
        }
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync(
          "{\"id\":\"cmpl-r\",\"model\":\"retry-model\",\"choices\":[{\"message\":{\"content\":\"Back online\"}}],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":2}}");
        return;
      }
      if (m == "err-404") { ctx.Response.StatusCode = 404; await ctx.Response.WriteAsync("{\"error\":{\"message\":\"model not found\"}}"); return; }
      if (m == "err-400-ctx") { ctx.Response.StatusCode = 400; await ctx.Response.WriteAsync("{\"error\":{\"message\":\"maximum context length exceeded\"}}"); return; }
      if (m == "err-400-bad") { ctx.Response.StatusCode = 400; await ctx.Response.WriteAsync("{\"error\":{\"message\":\"bad parameter\"}}"); return; }
      if (m == "err-401") { ctx.Response.StatusCode = 401; await ctx.Response.WriteAsync("{\"error\":{\"message\":\"unauthorized\"}}"); return; }
      if (m == "err-502") { ctx.Response.StatusCode = 502; await ctx.Response.WriteAsync("{\"error\":{\"message\":\"bad gateway\"}}"); return; }
      if (m == "err-stream")
      {
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "text/event-stream";
        await ctx.Response.WriteAsync("data: {\"error\":{\"code\":\"rate_limit\",\"message\":\"429 busy\"}}\n\n");
        return;
      }
      if (m == "err-mismatch")
      {
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "text/event-stream";
        await ctx.Response.WriteAsync("data: {\"request_id\":\"someone-elses-req\",\"choices\":[{\"delta\":{\"content\":\"leak\"}}]}\n\n");
        return;
      }
      ctx.Response.StatusCode = 404;
      await ctx.Response.WriteAsync("{}");
    });
    await using var _ = app;
    using var http = new HttpClient();

    var rateLimits = new List<AiRateLimitEvent>();
    var keyless = new LocalAiProvider(http, Config(), new LocalAiOptions(
      BaseUrl: url,
      OnRateLimit: ev => rateLimits.Add(ev),
      Delay: (_, _) => Task.CompletedTask,
      Jitter: () => 0));
    var authed = new LocalAiProvider(http, Config(), new LocalAiOptions(BaseUrl: url, ApiKey: "loc-secret"));

    Assert.Equal(expected["name"]!.GetValue<string>(), keyless.Name);

    var nonStreamEvents = await CollectAsync(keyless.ChatAsync(JsonNode.Parse(
      "{\"model\":\"non-stream-model\",\"system\":\"Be concise\",\"messages\":[" +
      "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"Look\"},{\"type\":\"image\",\"mediaType\":\"image/png\",\"data\":\"AQID\"},{\"type\":\"document\",\"mediaType\":\"application/pdf\",\"data\":\"AA==\"}]}," +
      "{\"role\":\"assistant\",\"content\":[{\"type\":\"tool_use\",\"id\":\"tc_0\",\"name\":\"calc\",\"input\":{\"x\":1}}]}," +
      "{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"tc_0\",\"content\":{\"sum\":2}}]}" +
      "],\"stop\":[\"a\",\"b\",\"c\",\"d\",\"e\"],\"thinking\":{\"effort\":\"medium\"}," +
      "\"tools\":[{\"name\":\"calc\",\"description\":\"Calc\",\"parameters\":{\"type\":\"object\"}}]," +
      "\"toolChoice\":\"required\",\"endUserId\":\"eu-1\",\"requestId\":\"req-loc-ns\"," +
      "\"extraBody\":{\"seed\":7,\"tools\":\"poison\",\"tool_choice\":\"poison\",\"stream_options\":\"poison\",\"max_completion_tokens\":99},\"stream\":false}")!.AsObject()));
    NormalizeEndpoints(nonStreamEvents);

    var reqKeyless = recorded[^1];
    Assert.Equal(expected["reqKeyless"]!["path"]!.GetValue<string>(), reqKeyless.Path);
    Assert.Null(reqKeyless.Auth);
    Assert.Equal(expected["reqKeyless"]!["hasRequestId"]!.GetValue<bool>(), reqKeyless.HasRequestId);
    Assert.True(JsonNode.DeepEquals(expected["reqKeyless"]!["body"], reqKeyless.Body), $"expected {expected["reqKeyless"]!["body"]} got {reqKeyless.Body}");
    Assert.True(JsonNode.DeepEquals(expected["nonStreamEvents"], nonStreamEvents), $"expected {expected["nonStreamEvents"]} got {nonStreamEvents}");

    await CollectAsync(authed.ChatAsync(JsonNode.Parse(
      "{\"model\":\"non-stream-model\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"stream\":false}")!.AsObject()));
    Assert.Equal(expected["reqAuthedAuthHeader"]!.GetValue<string>(), recorded[^1].Auth);

    var streamEvents = await CollectAsync(keyless.ChatAsync(JsonNode.Parse(
      "{\"model\":\"stream-model\",\"messages\":[{\"role\":\"user\",\"content\":\"stream\"}],\"requestId\":\"req-loc-1\",\"stream\":true}")!.AsObject()), dropKeepAlive: true);
    NormalizeEndpoints(streamEvents);
    Assert.True(JsonNode.DeepEquals(expected["streamEvents"], streamEvents), $"expected {expected["streamEvents"]} got {streamEvents}");

    var retryEvents = await CollectAsync(keyless.ChatAsync(JsonNode.Parse(
      "{\"model\":\"retry-model\",\"messages\":[{\"role\":\"user\",\"content\":\"retry\"}],\"requestId\":\"req-loc-retry\",\"stream\":false}")!.AsObject()));
    NormalizeEndpoints(retryEvents);
    Assert.True(JsonNode.DeepEquals(expected["retryEvents"], retryEvents));
    Assert.Equal(expected["retryHits"]!.GetValue<int>(), retryHits);
    Assert.Single(rateLimits);
    var rlExp = expected["rateLimits"]![0]!;
    Assert.Equal(rlExp["provider"]!.GetValue<string>(), rateLimits[0].Provider);
    Assert.Equal(rlExp["model"]!.GetValue<string>(), rateLimits[0].Model);
    Assert.Equal(rlExp["status"]!.GetValue<int>(), rateLimits[0].Status);
    Assert.Equal(rlExp["attempt"]!.GetValue<int>(), rateLimits[0].Attempt);
    Assert.Equal(rlExp["willRetry"]!.GetValue<bool>(), rateLimits[0].WillRetry);
    Assert.Equal(rlExp["retryAfterSeconds"]!.GetValue<int>(), rateLimits[0].RetryAfterSeconds);

    Assert.True(JsonNode.DeepEquals(expected["err404"], await CollectAsync(keyless.ChatAsync(JsonNode.Parse("{\"model\":\"err-404\",\"messages\":[{\"role\":\"user\",\"content\":\"x\"}],\"stream\":false}")!.AsObject()))));
    Assert.True(JsonNode.DeepEquals(expected["err400Ctx"], await CollectAsync(keyless.ChatAsync(JsonNode.Parse("{\"model\":\"err-400-ctx\",\"messages\":[{\"role\":\"user\",\"content\":\"x\"}],\"stream\":false}")!.AsObject()))));
    Assert.True(JsonNode.DeepEquals(expected["err400Bad"], await CollectAsync(keyless.ChatAsync(JsonNode.Parse("{\"model\":\"err-400-bad\",\"messages\":[{\"role\":\"user\",\"content\":\"x\"}],\"stream\":false}")!.AsObject()))));
    Assert.True(JsonNode.DeepEquals(expected["err401"], await CollectAsync(keyless.ChatAsync(JsonNode.Parse("{\"model\":\"err-401\",\"messages\":[{\"role\":\"user\",\"content\":\"x\"}],\"stream\":false}")!.AsObject()))));
    Assert.True(JsonNode.DeepEquals(expected["err502"], await CollectAsync(keyless.ChatAsync(JsonNode.Parse("{\"model\":\"err-502\",\"messages\":[{\"role\":\"user\",\"content\":\"x\"}],\"stream\":false}")!.AsObject()))));
    Assert.True(JsonNode.DeepEquals(expected["errStream"], await CollectAsync(keyless.ChatAsync(JsonNode.Parse("{\"model\":\"err-stream\",\"messages\":[{\"role\":\"user\",\"content\":\"x\"}],\"stream\":true}")!.AsObject()), dropKeepAlive: true)));
    Assert.True(JsonNode.DeepEquals(expected["errMismatch"], await CollectAsync(keyless.ChatAsync(JsonNode.Parse("{\"model\":\"err-mismatch\",\"messages\":[{\"role\":\"user\",\"content\":\"x\"}],\"requestId\":\"req-ours\",\"stream\":true}")!.AsObject()), dropKeepAlive: true)));
  }

  [Fact]
  public async Task LlmAgentsMatchesPublishedContract()
  {
    var expected = await Published.RunJson("ai-google-local.mjs", "{\"mode\":\"agents\"}");

    var bonds = new Bonds([]);
    var chat = new ChatProviders(bonds);
    var agents = new LlmAgentsProvider(chat);
    Assert.Equal(expected["name"]!.GetValue<string>(), agents.Name);

    var val = expected["validation"]!;
    var exNeither = await Assert.ThrowsAsync<ArgumentException>(() => agents.RunAsync(new AgentRunInput()));
    Assert.Equal(val["valNeither"]!["message"]!.GetValue<string>(), exNeither.Message);
    var exBoth = await Assert.ThrowsAsync<ArgumentException>(() => agents.RunAsync(new AgentRunInput(
      Task: "a",
      Messages: new JsonArray(new JsonObject { ["role"] = "user", ["content"] = "b" }))));
    Assert.Equal(val["valBoth"]!["message"]!.GetValue<string>(), exBoth.Message);
    var exBadMax = await Assert.ThrowsAsync<ArgumentException>(() => agents.RunAsync(new AgentRunInput(Task: "a", MaxToolResultChars: 0)));
    Assert.Equal(val["valBadMaxChars"]!["message"]!.GetValue<string>(), exBadMax.Message);
    var exBadSteps = await Assert.ThrowsAsync<ArgumentException>(() => agents.RunAsync(new AgentRunInput(Task: "a", MaxSteps: double.PositiveInfinity)));
    Assert.Equal(val["valBadMaxSteps"]!["message"]!.GetValue<string>(), exBadSteps.Message);
    var exMissing = await Assert.ThrowsAsync<InvalidOperationException>(() => agents.RunAsync(new AgentRunInput(Task: "a", Provider: "no-such-ai")));
    Assert.Equal(val["valMissingNamed"]!["message"]!.GetValue<string>(), exMissing.Message);

    var tools = new[]
    {
      new AgentToolDefinition("add", "Add", new JsonObject { ["type"] = "object" }, input =>
      {
        var obj = input!.AsObject();
        return Task.FromResult<object?>(obj["a"]!.GetValue<int>() + obj["b"]!.GetValue<int>());
      }),
      new AgentToolDefinition("boom", "Fail", new JsonObject { ["type"] = "object" }, _ => throw new InvalidOperationException("kaboom")),
      new AgentToolDefinition("big", "Big", new JsonObject { ["type"] = "object" }, _ => Task.FromResult<object?>("abcd\ud83d\ude00efgh")),
    };

    var turnNum = 0;
    JsonNode? turn2Messages = null;
    chat.SetProvider(new ScriptedChatProvider("mock-agent-ai", opts =>
    {
      turnNum++;
      if (turnNum == 1)
      {
        return YieldEvents([
          new JsonObject { ["type"] = "thinking", ["content"] = "plan first" },
          new JsonObject { ["type"] = "text", ["content"] = "Calling tools" },
          new JsonObject { ["type"] = "tool_use", ["id"] = "c1", ["name"] = "add", ["input"] = new JsonObject { ["a"] = 2, ["b"] = 3 } },
          new JsonObject { ["type"] = "tool_use", ["id"] = "c2", ["name"] = "boom", ["input"] = new JsonObject() },
          new JsonObject { ["type"] = "tool_use", ["id"] = "c3", ["name"] = "ghost", ["input"] = new JsonObject() },
          new JsonObject { ["type"] = "tool_use", ["id"] = "c4", ["name"] = "big", ["input"] = new JsonObject() },
          new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 10, ["outputTokens"] = 5, ["cacheCreationInputTokens"] = 4 } },
        ]);
      }
      turn2Messages = opts["messages"]?.DeepClone();
      return YieldEvents([
        new JsonObject { ["type"] = "text", ["content"] = "Done: 5" },
        new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 20, ["outputTokens"] = 7, ["cacheReadInputTokens"] = 4 } },
      ]);
    }));

    var loopResult = await agents.RunAsync(new AgentRunInput(
      Task: "compute",
      Tools: tools,
      MaxToolResultChars: 5,
      Thinking: new JsonObject { ["effort"] = "low" }));

    var loopExp = expected["loop"]!;
    Assert.True(JsonNode.DeepEquals(loopExp["turn2Messages"], turn2Messages), $"expected {loopExp["turn2Messages"]} got {turn2Messages}");
    var resExp = loopExp["loopResult"]!;
    Assert.Equal(resExp["output"]!.GetValue<string>(), loopResult.Output);
    Assert.Equal(resExp["usage"]!["inputTokens"]!.GetValue<int>(), loopResult.Usage.InputTokens);
    Assert.Equal(resExp["usage"]!["outputTokens"]!.GetValue<int>(), loopResult.Usage.OutputTokens);
    Assert.Equal(resExp["usage"]!["cacheCreationInputTokens"]!.GetValue<int>(), loopResult.Usage.CacheCreationInputTokens);
    Assert.Equal(resExp["usage"]!["cacheReadInputTokens"]!.GetValue<int>(), loopResult.Usage.CacheReadInputTokens);
    Assert.Single(loopResult.Steps);
    Assert.Equal(resExp["steps"]![0]!["text"]!.GetValue<string>(), loopResult.Steps[0].Text);
    var callsExp = resExp["steps"]![0]!["toolCalls"]!.AsArray();
    Assert.Equal(callsExp.Count, loopResult.Steps[0].ToolCalls.Length);
    for (int i = 0; i < callsExp.Count; i++)
    {
      var ce = callsExp[i]!;
      var ca = loopResult.Steps[0].ToolCalls[i];
      Assert.Equal(ce["id"]!.GetValue<string>(), ca.Id);
      Assert.Equal(ce["name"]!.GetValue<string>(), ca.Name);
      Assert.Equal(ce["isError"]?.GetValue<bool>() ?? false, ca.IsError);
      var actualRes = ca.Result is JsonNode jn ? jn : JsonSerializer.SerializeToNode(ca.Result);
      Assert.True(JsonNode.DeepEquals(ce["result"], actualRes), $"tool {i} expected {ce["result"]} got {actualRes}");
    }

    var errTurn = 0;
    chat.SetProvider(new ScriptedChatProvider("mock-err-ai", _ =>
    {
      errTurn++;
      return errTurn == 1
        ? YieldEvents([
            new JsonObject { ["type"] = "tool_use", ["id"] = "e1", ["name"] = "add", ["input"] = new JsonObject { ["a"] = 1, ["b"] = 1 } },
            new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 10, ["outputTokens"] = 5 } },
          ])
        : YieldEvents([
            new JsonObject { ["type"] = "usage", ["usage"] = new JsonObject { ["inputTokens"] = 20, ["outputTokens"] = 4 } },
            new JsonObject { ["type"] = "error", ["message"] = "upstream boom" },
          ]);
    }));

    var midErr = await Assert.ThrowsAsync<AgentRunException>(() => agents.RunAsync(new AgentRunInput(Task: "fail mid", Tools: tools)));
    var midExp = expected["midRunErr"]!;
    Assert.Equal(midExp["message"]!.GetValue<string>(), midErr.Message);
    Assert.Equal(midExp["usage"]!["inputTokens"]!.GetValue<int>(), midErr.Usage.InputTokens);
    Assert.Equal(midExp["usage"]!["outputTokens"]!.GetValue<int>(), midErr.Usage.OutputTokens);
    Assert.Equal(midExp["stepsCount"]!.GetValue<int>(), midErr.Steps.Length);

    chat.SetProvider(new ScriptedChatProvider("mock-budget", _ => YieldEvents([
      new JsonObject { ["type"] = "tool_use", ["id"] = "b1", ["name"] = "add", ["input"] = new JsonObject { ["a"] = 1, ["b"] = 2 } },
      new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 5, ["outputTokens"] = 3 } },
    ])));
    var budgetNote = await agents.RunAsync(new AgentRunInput(Task: "loop", Tools: tools, MaxSteps: 1));
    Assert.Equal(expected["budgetNote"]!["output"]!.GetValue<string>(), budgetNote.Output);

    var synTurn = 0;
    JsonNode? synTurnTools = new JsonObject();
    chat.SetProvider(new ScriptedChatProvider("mock-syn-ok", opts =>
    {
      synTurn++;
      if (synTurn == 1)
      {
        return YieldEvents([
          new JsonObject { ["type"] = "tool_use", ["id"] = "s1", ["name"] = "add", ["input"] = new JsonObject { ["a"] = 4, ["b"] = 6 } },
          new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 6, ["outputTokens"] = 2 } },
        ]);
      }
      synTurnTools = opts["tools"];
      return YieldEvents([
        new JsonObject { ["type"] = "text", ["content"] = "Synthesized: 10" },
        new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 12, ["outputTokens"] = 4 } },
      ]);
    }));
    var synOk = await agents.RunAsync(new AgentRunInput(Task: "sum", Tools: tools, MaxSteps: 1, FinalSynthesisOnBudgetExhaustion: true));
    var synExp = expected["synthesis"]!;
    Assert.Equal(synExp["synOk"]!["output"]!.GetValue<string>(), synOk.Output);
    Assert.Equal(synExp["synOk"]!["usage"]!["inputTokens"]!.GetValue<int>(), synOk.Usage.InputTokens);
    Assert.Equal(synExp["synOk"]!["usage"]!["outputTokens"]!.GetValue<int>(), synOk.Usage.OutputTokens);
    Assert.Null(synTurnTools);

    async Task<AgentRunException> RunSynFailureAsync(JsonObject[] turn2Events)
    {
      var t = 0;
      chat.SetProvider(new ScriptedChatProvider("mock-syn-fail", _ =>
      {
        t++;
        return t == 1
          ? YieldEvents([
              new JsonObject { ["type"] = "tool_use", ["id"] = "f1", ["name"] = "add", ["input"] = new JsonObject { ["a"] = 1, ["b"] = 1 } },
              new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 3, ["outputTokens"] = 2 } },
            ])
          : YieldEvents(turn2Events);
      }));
      return await Assert.ThrowsAsync<AgentRunException>(() =>
        agents.RunAsync(new AgentRunInput(Task: "sum", Tools: tools, MaxSteps: 1, FinalSynthesisOnBudgetExhaustion: true)));
    }

    var synToolErr = await RunSynFailureAsync([
      new JsonObject { ["type"] = "tool_use", ["id"] = "f2", ["name"] = "add", ["input"] = new JsonObject { ["a"] = 2, ["b"] = 2 } },
      new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 5, ["outputTokens"] = 1 } },
    ]);
    Assert.Equal(synExp["synToolErr"]!["message"]!.GetValue<string>(), synToolErr.Message);

    var synReasonErr = await RunSynFailureAsync([
      new JsonObject { ["type"] = "thinking", ["content"] = "still thinking" },
      new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 5, ["outputTokens"] = 1 } },
    ]);
    Assert.Equal(synExp["synReasoningOnlyErr"]!["message"]!.GetValue<string>(), synReasonErr.Message);

    var synEmptyErr = await RunSynFailureAsync([
      new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 5, ["outputTokens"] = 1 } },
    ]);
    Assert.Equal(synExp["synEmptyErr"]!["message"]!.GetValue<string>(), synEmptyErr.Message);
  }

  [Fact]
  public async Task TeleOcrMatchesPublishedContract()
  {
    var expected = await Published.RunJson("ai-google-local.mjs", "{\"mode\":\"teleocr\"}");

    JsonNode? capturedReq = null;
    var mockAi = new ScriptedChatProvider("mock-teleocr-ai", opts =>
    {
      capturedReq = opts.DeepClone();
      return YieldEvents([
        new JsonObject { ["type"] = "text", ["content"] = "  Hello " },
        new JsonObject { ["type"] = "text", ["content"] = "OCR World  " },
        new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 100, ["outputTokens"] = 12 } },
      ]);
    });

    var provider = new TeleOcrProvider(config: Config(), options: new TeleOcrOptions(Ai: mockAi));
    var c = expected["constants"]!;
    Assert.Equal(c["name"]!.GetValue<string>(), provider.Name);
    Assert.Equal(TeleOcrProvider.DefaultModel, c["defaultModel"]!.GetValue<string>());
    Assert.Equal(TeleOcrProvider.DefaultMaxOutputTokens, c["defaultMaxTokens"]!.GetValue<int>());
    Assert.Equal(TeleOcrProvider.SystemPrompt, c["systemPrompt"]!.GetValue<string>());
    Assert.Equal(TeleOcrProvider.LayoutImageSize, c["layoutImageSize"]!.GetValue<int>());
    Assert.Equal(c["otslTokens"]!.AsArray().Select(n => n!.GetValue<string>()), TeleOcrProvider.OtslTokens);
    foreach (var pair in c["prompts"]!.AsObject())
      Assert.Equal(pair.Value!.GetValue<string>(), TeleOcrProvider.Prompts[pair.Key]);

    var otsl = expected["otsl"]!;
    Assert.Equal(otsl["simple"]!.GetValue<string>(), TeleOcrProvider.ConvertOtslToHtml("<fcel>A<fcel>B<nl><fcel>1<fcel>2<nl>"));
    Assert.Equal(otsl["spans"]!.GetValue<string>(), TeleOcrProvider.ConvertOtslToHtml("<fcel>Header<lcel><nl><fcel>Left<fcel>R1<nl><ucel><fcel>R2<nl>"));
    Assert.Equal(otsl["xcel"]!.GetValue<string>(), TeleOcrProvider.ConvertOtslToHtml("<fcel>Big<lcel><fcel>C<nl><ucel><xcel><fcel>D<nl>"));
    Assert.Equal(otsl["escaped"]!.GetValue<string>(), TeleOcrProvider.ConvertOtslToHtml("<fcel>a < b & \"c\" 'd'<nl>"));
    Assert.Equal(otsl["passthrough"]!.GetValue<string>(), TeleOcrProvider.ConvertOtslToHtml("<table><tr><td>ok</td></tr></table>"));
    Assert.Equal(otsl["empty"]!.GetValue<string>(), TeleOcrProvider.ConvertOtslToHtml(""));

    var f = expected["formulas"]!;
    Assert.Equal(f["brackets"]!.GetValue<string>(), TeleOcrProvider.FormatFormula(@"\[E = mc^2\]"));
    Assert.Equal(f["bare"]!.GetValue<string>(), TeleOcrProvider.FormatFormula("x^2 + y^2"));
    Assert.Equal(f["alreadyDouble"]!.GetValue<string>(), TeleOcrProvider.FormatFormula("$$already$$"));
    Assert.Equal(f["alreadySingle"]!.GetValue<string>(), TeleOcrProvider.FormatFormula("$inline$"));

    var rec = expected["recognize"]!;
    var ocrResult = await provider.Recognize([1, 2, 3, 4], "image/png", "fr");
    Assert.True(JsonNode.DeepEquals(rec["capturedReq"], capturedReq), $"expected {rec["capturedReq"]} got {capturedReq}");
    Assert.True(JsonNode.DeepEquals(rec["ocrResult"], ocrResult), $"expected {rec["ocrResult"]} got {ocrResult}");

    var truncProvider = new TeleOcrProvider(
      config: Config(),
      options: new TeleOcrOptions(
        Ai: new ScriptedChatProvider("mock-trunc", _ => YieldEvents([
          new JsonObject { ["type"] = "text", ["content"] = "cut off text " },
          new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 50, ["outputTokens"] = 10 } },
        ])),
        MaxOutputTokens: 10));
    var truncEx = await Assert.ThrowsAsync<TeleOcrTruncatedException>(() => truncProvider.Recognize([9], "image/jpeg"));
    Assert.Equal(rec["truncErr"]!["message"]!.GetValue<string>(), truncEx.Message);
    Assert.Equal(rec["truncErr"]!["partialText"]!.GetValue<string>(), truncEx.PartialText);
    Assert.Equal(rec["truncErr"]!["maxOutputTokens"]!.GetValue<int>(), truncEx.MaxOutputTokens);

    var errProvider = new TeleOcrProvider(
      config: Config(),
      options: new TeleOcrOptions(
        Ai: new ScriptedChatProvider("mock-err", _ => YieldEvents([
          new JsonObject { ["type"] = "error", ["message"] = "vllm down", ["errorKey"] = "ai.error.apiError" },
        ]))));
    var modelEx = await Assert.ThrowsAsync<GenerationException>(() => errProvider.Recognize([9], "image/png"));
    Assert.Equal(rec["modelErr"]!["message"]!.GetValue<string>(), modelEx.Message);
    Assert.Equal(rec["modelErr"]!["errorKey"]!.GetValue<string>(), modelEx.ErrorKey);
  }

  [Fact]
  public async Task MadladTranslationMatchesPublishedContract()
  {
    var expected = await Published.RunJson("ai-google-local.mjs", "{\"mode\":\"madlad\"}");

    var known = new HashSet<string>(StringComparer.Ordinal)
    {
      "ms_Arab", "de", "zh", "zh_Hant", "no", "pt", "es", "he", "id", "fil", "kk",
    };
    foreach (var pair in expected["mappedCodes"]!.AsObject())
      Assert.Equal(pair.Value!.GetValue<string>(), MadladTranslationProvider.ToMadladLanguage(pair.Key, known));
    foreach (var pair in expected["mappedNames"]!.AsObject())
      Assert.Equal(pair.Value!.GetValue<string>(), MadladTranslationProvider.LanguageName(pair.Key));

    var (pieces, originals) = MadladTranslationProvider.SplitProtected("Hi {{name}}, {{count}} items!", ["{{name}}", "{{count}}"]);
    Assert.Equal(expected["splitSample"]!["pieces"]!.AsArray().Select(n => n!.GetValue<string>()), pieces);
    Assert.Equal(expected["splitSample"]!["originals"]!.AsArray().Select(n => n!.GetValue<string>()), originals);

    var formsExp = expected["maskedForms"]!.AsArray();
    Assert.Equal(formsExp.Count, MadladTranslationProvider.MarkerForms.Length);
    for (int i = 0; i < formsExp.Count; i++)
    {
      var fe = formsExp[i]!;
      var form = MadladTranslationProvider.MarkerForms[i];
      var masked = MadladTranslationProvider.MaskWith(pieces, form);
      Assert.Equal(fe["name"]!.GetValue<string>(), form.Name);
      Assert.Equal(fe["masked"]!.GetValue<string>(), masked);
      Assert.Equal(fe["intactOk"]!.GetValue<bool>(), MadladTranslationProvider.MarkersIntact(masked, originals.Length, form));
      Assert.Equal(fe["intactMissing"]!.GetValue<bool>(), MadladTranslationProvider.MarkersIntact("Hi [0]", originals.Length, form));
      Assert.Equal(fe["unmasked"]!.GetValue<string>(), MadladTranslationProvider.UnmaskWith(masked, originals, form));
    }

    Assert.Equal(expected["isTranslatableAlpha"]!.GetValue<bool>(), MadladTranslationProvider.IsTranslatable(" hello "));
    Assert.Equal(expected["isTranslatablePunct"]!.GetValue<bool>(), MadladTranslationProvider.IsTranslatable(" — ! "));
    Assert.Equal(expected["assembled"]!.GetValue<string>(), MadladTranslationProvider.AssemblePieces(["Hello ", " !"], ["Hallo", " !"], ["{{name}}"]));

    var translateCalls = 0;
    string? authHeader = null;
    var (app, url) = await StartStubAsync(async (ctx, body) =>
    {
      ctx.Response.ContentType = "application/json";
      if (ctx.Request.Path.Value == "/languages")
      {
        authHeader = ctx.Request.Headers.Authorization.FirstOrDefault();
        await ctx.Response.WriteAsync("{\"languages\":[\"de\",\"kk\",\"zh_Hant\"]}");
        return;
      }
      if (ctx.Request.Path.Value == "/translate")
      {
        translateCalls++;
        var req = JsonNode.Parse(body)!.AsObject();
        var target = req["target"]!.GetValue<string>();
        var outArr = new JsonArray();
        foreach (var node in req["texts"]!.AsArray())
        {
          var t = node!.GetValue<string>();
          string res;
          if (t.Contains("PASS1", StringComparison.Ordinal)) res = $"{target}:{t}";
          else if (t.Contains("PASS2", StringComparison.Ordinal)) res = t.Contains("<x0/>", StringComparison.Ordinal) ? $"{target}:{t}" : $"{target}:dropped";
          else if (t.Contains("PASS3", StringComparison.Ordinal)) res = t.Contains("⟦0⟧", StringComparison.Ordinal) ? $"{target}:{t}" : $"{target}:dropped";
          else if (t.Contains("PIECE", StringComparison.Ordinal))
            res = t.Contains("[0]", StringComparison.Ordinal) || t.Contains("<x0/>", StringComparison.Ordinal) || t.Contains("⟦0⟧", StringComparison.Ordinal)
              ? $"{target}:dropped"
              : $"{target}:{t}";
          else res = $"{target}:{t}";
          outArr.Add(res);
        }
        await ctx.Response.WriteAsync(new JsonObject { ["translations"] = outArr }.ToJsonString());
        return;
      }
      ctx.Response.StatusCode = 404;
      await ctx.Response.WriteAsync("{\"error\":\"not found\"}");
    });
    await using var _ = app;
    using var http = new HttpClient();

    var provider = new MadladTranslationProvider(http, Config(), new MadladOptions(
      BaseUrl: url,
      ApiKey: "madlad-key",
      BatchSize: 2,
      Delay: (_, _) => Task.CompletedTask));
    Assert.Equal(expected["name"]!.GetValue<string>(), provider.Name);

    var translated = await provider.Translate(JsonNode.Parse(
      "{\"text\":[\"PASS1 {{x}} ok\",\"PASS2 {{x}} ok\",\"PASS3 {{x}} ok\",\"PIECE {{x}} tail\"],\"sourceLang\":\"en\",\"targetLang\":\"zh-TW\",\"protect\":[\"{{x}}\"]}")!.AsObject());
    Assert.Equal(expected["authHeader"]!.GetValue<string>(), authHeader);
    Assert.Equal(expected["translateCalls"]!.GetValue<int>(), translateCalls);
    Assert.True(JsonNode.DeepEquals(expected["translateResult"], translated), $"expected {expected["translateResult"]} got {translated}");

    var unsupEx = await Assert.ThrowsAsync<TranslationCodeException>(() => provider.Translate(new JsonObject { ["text"] = "Hello", ["targetLang"] = "zz-unknown" }));
    Assert.Equal(expected["unsupportedErr"]!["code"]!.GetValue<string>(), unsupEx.Code);
    Assert.Equal(expected["unsupportedErr"]!["targetLang"]!.GetValue<string>(), unsupEx.TargetLang);
    Assert.Equal(expected["unsupportedErr"]!["message"]!.GetValue<string>(), unsupEx.Message);

    var langs = await provider.GetSupportedLanguagesAsync();
    Assert.True(JsonNode.DeepEquals(expected["languages"], langs), $"expected {expected["languages"]} got {langs}");

    var (charCount, charLimit) = await provider.GetUsageAsync();
    Assert.Equal(expected["usage"]!["characterCount"]!.GetValue<long>(), charCount);
    Assert.Equal(expected["usage"]!["isInfinity"]!.GetValue<bool>(), double.IsPositiveInfinity(charLimit));
  }

  [Fact]
  public async Task BergamotTranslationMatchesPublishedContract()
  {
    var expected = await Published.RunJson("ai-google-local.mjs", "{\"mode\":\"bergamot\"}");

    var c = expected["constants"]!;
    Assert.Equal(BergamotModelStore.DefaultRecordsUrl, c["defaultRecordsUrl"]!.GetValue<string>());
    Assert.Equal(BergamotModelStore.DefaultAttachmentsUrl, c["defaultAttachmentsUrl"]!.GetValue<string>());
    Assert.Equal(BergamotModelStore.MaxModelMajorVersion, c["maxModelMajorVersion"]!.GetValue<int>());
    Assert.Equal(BergamotModelStore.RuntimeWasmSha256, c["runtimeWasmSha256"]!.GetValue<string>());
    Assert.Equal(BergamotModelStore.RuntimeGlueSha256, c["runtimeGlueSha256"]!.GetValue<string>());

    foreach (var pair in expected["mappedCodes"]!.AsObject())
      Assert.Equal(pair.Value!.GetValue<string>(), BergamotTranslationProvider.ToBergamotLanguage(pair.Key));
    foreach (var pair in expected["mappedNames"]!.AsObject())
      Assert.Equal(pair.Value!.GetValue<string>(), BergamotTranslationProvider.LanguageName(pair.Key));

    string?[] filterExprs =
    [
      null,
      "env.appinfo.OS == 'Linux'",
      "env.appinfo.OS == 'Darwin'",
      "env.appinfo.OS == 'Darwin' || env.channel == 'release'",
      "env.channel != 'nightly' && env.appinfo.OS == 'Linux'",
      "env.unknown == 'x'",
    ];
    var filterExp = expected["filterResults"]!.AsArray();
    for (int i = 0; i < filterExprs.Length; i++)
      Assert.Equal(filterExp[i]!.GetValue<bool>(), BergamotModelStore.MatchesServer(filterExprs[i]));

    var p = expected["protect"]!;
    Assert.Equal(p["escaped"]!.GetValue<string>(), BergamotTranslationProvider.EscapeHtml("a < b > c & d"));
    Assert.Equal(p["decoded"]!.GetValue<string>(), BergamotTranslationProvider.DecodeEntities("&amp;&lt;&gt;&quot;&apos;&nbsp;&#65;&#x42;"));

    const string protectText = "Hello {{name}}, count {{n}}!";
    var spans = BergamotTranslationProvider.FindProtected(protectText, ["{{name}}", "{{n}}"]);
    var spansExp = p["spans"]!.AsArray();
    Assert.Equal(spansExp.Count, spans.Length);
    for (int i = 0; i < spans.Length; i++)
    {
      Assert.Equal(spansExp[i]!["text"]!.GetValue<string>(), spans[i].Text);
      Assert.Equal(spansExp[i]!["spaceBefore"]!.GetValue<bool>(), spans[i].SpaceBefore);
      Assert.Equal(spansExp[i]!["spaceAfter"]!.GetValue<bool>(), spans[i].SpaceAfter);
    }

    var maskedTok = BergamotTranslationProvider.MaskTokens(protectText, ["{{name}}", "{{n}}"]);
    Assert.Equal(p["maskedTok"]!.GetValue<string>(), maskedTok);
    Assert.Equal(p["intactOk"]!.GetValue<bool>(), BergamotTranslationProvider.TokensIntact(maskedTok, spans.Length));
    Assert.Equal(p["intactBad"]!.GetValue<bool>(), BergamotTranslationProvider.TokensIntact("Hello ⟦0⟧", spans.Length));
    Assert.Equal(p["unmaskedTok"]!.GetValue<string>(), BergamotTranslationProvider.UnmaskTokens(maskedTok, spans));
    Assert.Equal(p["maskedHtmlPlain"]!.GetValue<string>(), BergamotTranslationProvider.MaskHtml("a < b & {{name}}", ["{{name}}"], false));
    Assert.Equal(p["maskedHtmlMarkup"]!.GetValue<string>(), BergamotTranslationProvider.MaskHtml("<b>{{name}}</b>", ["{{name}}"], true));
    Assert.Equal(
      p["unmaskedEn"]!.GetValue<string>(),
      BergamotTranslationProvider.UnmaskHtml("Hallo<x id=\"0\"></x>Welt", [new BergamotProtectedSpan("{{name}}", true, true)], "Hello {{name}} World", false));
    Assert.Equal(
      p["unmaskedJa"]!.GetValue<string>(),
      BergamotTranslationProvider.UnmaskHtml("こんにちは<x id=\"0\"></x>世界", [new BergamotProtectedSpan("{{name}}", true, true)], "Hello {{name}} World", false));
    Assert.Equal(
      p["unmaskedMarkup"]!.GetValue<string>(),
      BergamotTranslationProvider.UnmaskHtml("<b><x id=\"0\"></x></b>", [new BergamotProtectedSpan("{{name}}", false, false)], "<b>{{name}}</b>", true));

    var files = new Dictionary<string, byte[]>(StringComparer.Ordinal);
    BergamotAttachment AddFile(string location, string content)
    {
      var bytes = Encoding.UTF8.GetBytes(content);
      var hash = Convert.ToHexStringLower(SHA256.HashData(bytes));
      files["/attachments/" + location] = bytes;
      return new BergamotAttachment(hash, bytes.Length, location);
    }
    IEnumerable<BergamotModelRecord> MkPair(string from, string to, string ver, string? filter = null) =>
    [
      new($"model.{from}{to}.intgemm.alphas.bin", from, to, ver, "model", AddFile($"{from}-{to}-{ver}-model.bin", $"M:{from}:{to}:{ver}"), filter),
      new($"lex.{from}{to}.s2t.bin", from, to, ver, "lex", AddFile($"{from}-{to}-{ver}-lex.bin", $"L:{from}:{to}:{ver}"), filter),
      new($"vocab.{from}{to}.spm", from, to, ver, "vocab", AddFile($"{from}-{to}-{ver}-vocab.spm", $"V:{from}:{to}:{ver}"), filter),
    ];

    var records = new List<BergamotModelRecord>();
    records.AddRange(MkPair("en", "de", "1.0"));
    records.AddRange(MkPair("en", "de", "2.0"));
    records.AddRange(MkPair("en", "de", "3.0"));
    records.AddRange(MkPair("de", "en", "1.0"));
    records.AddRange(MkPair("en", "ja", "1.0"));
    records.AddRange(MkPair("en", "fr", "1.0", "env.appinfo.OS == 'Darwin'"));

    var selected = BergamotModelStore.SelectModelSet(records, "en", "de");
    Assert.Equal(expected["registry"]!["selectedEnDeVersion"]!.GetValue<string>(), selected?.Version);
    var pairs = BergamotModelStore.AvailablePairs(records);
    var pairsJson = new JsonArray(pairs.Select(pair => (JsonNode)new JsonArray(pair.From, pair.To)).ToArray());
    Assert.True(JsonNode.DeepEquals(expected["registry"]!["pairs"], pairsJson));

    var recordsArr = new JsonArray();
    foreach (var r in records)
    {
      var item = new JsonObject
      {
        ["name"] = r.Name,
        ["fromLang"] = r.FromLang,
        ["toLang"] = r.ToLang,
        ["version"] = r.Version,
        ["fileType"] = r.FileType,
        ["attachment"] = new JsonObject
        {
          ["hash"] = r.Attachment.Hash,
          ["size"] = r.Attachment.Size,
          ["location"] = r.Attachment.Location,
        },
      };
      if (r.FilterExpression != null) item["filter_expression"] = r.FilterExpression;
      recordsArr.Add(item);
    }
    var recordsBody = new JsonObject { ["data"] = recordsArr }.ToJsonString();

    var (app, url) = await StartStubAsync(async (ctx, _) =>
    {
      var path = ctx.Request.Path.Value ?? "";
      if (path == "/records")
      {
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync(recordsBody);
        return;
      }
      if (files.TryGetValue(path, out var bytes))
      {
        ctx.Response.ContentType = "application/octet-stream";
        await ctx.Response.Body.WriteAsync(bytes);
        return;
      }
      ctx.Response.StatusCode = 404;
      await ctx.Response.WriteAsync("{\"error\":\"not found\"}");
    });
    await using var _ = app;
    using var http = new HttpClient();

    var cacheDir = Path.Combine(Path.GetTempPath(), $"mol-bergamot-cs-{Guid.NewGuid():N}");
    try
    {
      var engineCalls = new JsonArray();
      var engine = new StubBergamotEngine(req =>
      {
        engineCalls.Add(new JsonObject
        {
          ["modelKeys"] = new JsonArray(req.Models.Select(m => (JsonNode)JsonValue.Create(m.Key)!).ToArray()),
          ["texts"] = new JsonArray(req.Texts.Select(t => (JsonNode)JsonValue.Create(t)!).ToArray()),
          ["html"] = req.Html,
        });
        var prefix = string.Join(">", req.Models.Select(m => m.To));
        return Task.FromResult(req.Texts.Select(t =>
          !req.Html && t.Contains("DROP", StringComparison.Ordinal)
            ? "DE:dropped_token"
            : $"{prefix}:{t}").ToArray());
      });

      var provider = new BergamotTranslationProvider(http, Config(), new BergamotOptions(
        CacheDir: cacheDir,
        RecordsUrl: $"{url}/records",
        AttachmentsUrl: $"{url}/attachments/",
        Engine: engine));
      Assert.Equal(c["name"]!.GetValue<string>(), provider.Name);

      var tr = expected["translate"]!;
      var directRes = await provider.Translate(JsonNode.Parse(
        "{\"text\":[\"KEEP {{name}}\",\"DROP {{name}}\"],\"sourceLang\":\"en\",\"targetLang\":\"de\",\"protect\":[\"{{name}}\"]}")!.AsObject());
      var sameRes = await provider.Translate(new JsonObject { ["text"] = "Echo me", ["sourceLang"] = "en", ["targetLang"] = "EN-US" });
      var pivotRes = await provider.Translate(new JsonObject { ["text"] = "Hallo", ["sourceLang"] = "de", ["targetLang"] = "ja" });
      var htmlRes = await provider.Translate(JsonNode.Parse(
        "{\"text\":\"<b>Hi {{name}}</b>\",\"sourceLang\":\"en\",\"targetLang\":\"de\",\"protect\":[\"{{name}}\"],\"tagHandling\":\"html\"}")!.AsObject());

      Assert.True(JsonNode.DeepEquals(tr["engineCalls"], engineCalls), $"expected {tr["engineCalls"]} got {engineCalls}");
      Assert.True(JsonNode.DeepEquals(tr["directRes"], directRes), $"expected {tr["directRes"]} got {directRes}");
      Assert.True(JsonNode.DeepEquals(tr["sameRes"], sameRes), $"expected {tr["sameRes"]} got {sameRes}");
      Assert.True(JsonNode.DeepEquals(tr["pivotRes"], pivotRes), $"expected {tr["pivotRes"]} got {pivotRes}");
      Assert.True(JsonNode.DeepEquals(tr["htmlRes"], htmlRes), $"expected {tr["htmlRes"]} got {htmlRes}");

      var unsupEx = await Assert.ThrowsAsync<TranslationCodeException>(() =>
        provider.Translate(new JsonObject { ["text"] = "Hi", ["sourceLang"] = "en", ["targetLang"] = "kk" }));
      Assert.Equal(tr["unsupportedErr"]!["code"]!.GetValue<string>(), unsupEx.Code);
      Assert.Equal(tr["unsupportedErr"]!["sourceLang"]!.GetValue<string>(), unsupEx.SourceLang);
      Assert.Equal(tr["unsupportedErr"]!["targetLang"]!.GetValue<string>(), unsupEx.TargetLang);
      Assert.Equal(tr["unsupportedErr"]!["message"]!.GetValue<string>(), unsupEx.Message);

      var sourceLangs = await provider.GetSupportedLanguagesAsync("source");
      var targetLangs = await provider.GetSupportedLanguagesAsync("target");
      Assert.True(JsonNode.DeepEquals(tr["sourceLangs"], sourceLangs), $"expected {tr["sourceLangs"]} got {sourceLangs}");
      Assert.True(JsonNode.DeepEquals(tr["targetLangs"], targetLangs), $"expected {tr["targetLangs"]} got {targetLangs}");

      var (charCount, charLimit) = await provider.GetUsageAsync();
      Assert.Equal(tr["usage"]!["characterCount"]!.GetValue<long>(), charCount);
      Assert.Equal(tr["usage"]!["isInfinity"]!.GetValue<bool>(), double.IsPositiveInfinity(charLimit));
    }
    finally
    {
      if (Directory.Exists(cacheDir)) Directory.Delete(cacheDir, true);
    }
  }
}
