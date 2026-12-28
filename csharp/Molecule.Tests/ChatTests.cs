using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class ChatTests
{
  private sealed class ChunkedStream(byte[][] chunks) : Stream
  {
    private int index;
    private int offset;
    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override int Read(byte[] buffer, int offsetArg, int count) => ReadChunk(buffer.AsSpan(offsetArg, count));
    public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
      ValueTask.FromResult(ReadChunk(buffer.Span));

    private int ReadChunk(Span<byte> dest)
    {
      if (index >= chunks.Length) return 0;
      var current = chunks[index];
      int toCopy = Math.Min(dest.Length, current.Length - offset);
      current.AsSpan(offset, toCopy).CopyTo(dest);
      offset += toCopy;
      if (offset >= current.Length)
      {
        index++;
        offset = 0;
      }
      return toCopy;
    }

    public override long Seek(long offsetArg, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offsetArg, int count) => throw new NotSupportedException();
  }

  private sealed class HangingAfterChunksStream(byte[][] initialChunks) : Stream
  {
    private int index;
    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
    {
      if (index < initialChunks.Length)
      {
        var chunk = initialChunks[index++];
        chunk.CopyTo(buffer.Span);
        return chunk.Length;
      }
      await Task.Delay(Timeout.Infinite, cancellationToken);
      return 0;
    }

    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
  }

  private sealed class ScriptedHandler(JsonArray responses) : HttpMessageHandler
  {
    private int index;
    public JsonArray Requests { get; } = [];

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
      var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancel));
      Requests.Add(new JsonObject
      {
        ["url"] = request.RequestUri!.ToString(),
        ["body"] = body,
        ["id"] = Assert.Single(request.Headers.GetValues("X-Mol-Request-Id")),
        ["auth"] = request.Headers.Authorization?.ToString()
      });

      var spec = responses[Math.Min(index++, responses.Count - 1)]!.AsObject();
      if (spec["throw"]?.ToString() is { } msg) throw new HttpRequestException(msg);

      var status = (HttpStatusCode)(spec["status"]?.GetValue<int>() ?? 200);
      var response = new HttpResponseMessage(status);
      if (spec["nullBody"]?.GetValue<bool>() != true)
      {
        if (spec["chunks"] is JsonArray chunks)
        {
          var bytes = chunks.Select(c => Encoding.UTF8.GetBytes(c!.GetValue<string>())).ToArray();
          response.Content = new StreamContent(new ChunkedStream(bytes));
        }
        else
        {
          response.Content = new StringContent(spec["payload"]?.GetValue<string>() ?? "");
        }
      }

      if (spec["headers"] is JsonObject headers)
      {
        foreach (var (key, value) in headers)
        {
          if (value is null) continue;
          if (!response.Headers.TryAddWithoutValidation(key, value.ToString()) && response.Content is not null)
            response.Content.Headers.TryAddWithoutValidation(key, value.ToString());
        }
      }
      return response;
    }
  }

  private sealed class DelegateHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> fn) : HttpMessageHandler
  {
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel) => fn(request, cancel);
  }

  private static JsonObject ToJson(AiRateLimitEvent evt)
  {
    var obj = new JsonObject
    {
      ["provider"] = evt.Provider,
      ["model"] = evt.Model,
      ["status"] = evt.Status,
      ["attempt"] = evt.Attempt,
      ["willRetry"] = evt.WillRetry,
      ["retryInMs"] = evt.RetryInMs
    };
    if (evt.RetryAfterSeconds is int s) obj["retryAfterSeconds"] = s;
    if (evt.UpstreamError is not null)
    {
      var u = new JsonObject();
      if (evt.UpstreamError.Type is not null) u["type"] = evt.UpstreamError.Type;
      if (evt.UpstreamError.Message is not null) u["message"] = evt.UpstreamError.Message;
      obj["upstreamError"] = u;
    }
    return obj;
  }

  private static ChatProviderOptions BuildOptions(
    JsonObject cfg,
    JsonObject? envObj,
    Action<AiRateLimitEvent> onRateLimit)
  {
    Dictionary<string, string>? modelMap = null;
    if (cfg["modelMap"] is JsonObject mm)
      modelMap = mm.ToDictionary(p => p.Key, p => p.Value!.GetValue<string>());

    var envDict = new Dictionary<string, string?>();
    if (envObj is not null)
    {
      foreach (var (k, v) in envObj)
        envDict[k] = v?.GetValue<string>();
    }

    int? rateLimitRetries = null;
    bool retryUntilAborted = false;
    if (cfg["rateLimitRetries"] is JsonValue rlr)
    {
      if (rlr.TryGetValue<string>(out var rlrStr) && rlrStr == "until-aborted")
        retryUntilAborted = true;
      else if (rlr.TryGetValue<int>(out var rlrInt))
        rateLimitRetries = rlrInt;
    }

    return new ChatProviderOptions(
      ApiKey: cfg["apiKey"]?.GetValue<string>(),
      DefaultModel: cfg["defaultModel"]?.GetValue<string>(),
      MaxTokens: cfg["maxTokens"]?.GetValue<int>(),
      BaseUrl: cfg["baseUrl"]?.GetValue<string>(),
      CompletionsPath: cfg["completionsPath"]?.GetValue<string>(),
      ModelMap: modelMap,
      Api: cfg["api"]?.GetValue<string>(),
      QuotaSemantics: cfg["quotaSemantics"]?.GetValue<string>(),
      SupportsServerTools: cfg["supportsServerTools"]?.GetValue<bool>(),
      RateLimitRetries: rateLimitRetries,
      RetryUntilAborted: retryUntilAborted,
      WaitForCredit: cfg["waitForCredit"]?.GetValue<bool>() ?? false,
      OnRateLimit: onRateLimit,
      Delay: (_, ct) => { ct.ThrowIfCancellationRequested(); return Task.CompletedTask; },
      Jitter: () => 0,
      Env: k => envDict.GetValueOrDefault(k));
  }

  [Fact]
  public async Task PublishedChatCompletions()
  {
    var published = JsonNode.Parse(await Published.Run("chat.mjs"))!;

    // 1. Baseline 14 samples using the standard IConfiguration DI constructor
    var baseline = published["baseline"]!.AsArray();
    Assert.Equal(14, baseline.Count);
    foreach (var item in baseline)
    {
      var sample = item!.AsObject();
      var name = sample["name"]!.GetValue<string>();
      var handler = new ScriptedHandler(sample["responses"]!.AsArray());
      using var client = new HttpClient(handler);
      var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
      {
        [name + "_API_KEY"] = "fixture",
        [name + "_BASE_URL"] = "http://127.0.0.1:39999"
      }).Build();
      var provider = new ChatCompletions(client, config, name);
      var events = new JsonArray();
      await foreach (var evt in provider.ChatAsync(sample["options"]!.AsObject()))
        events.Add(evt);
      Assert.True(JsonNode.DeepEquals(sample["requests"], handler.Requests), $"{sample["id"]} requests:\nexpected: {sample["requests"]}\nactual:   {handler.Requests}");
      Assert.True(JsonNode.DeepEquals(sample["events"], events), $"{sample["id"]} events:\nexpected: {sample["events"]}\nactual:   {events}");
    }

    // 2. DeepSeek image token estimation matrix (63 rows)
    var dsMatrix = published["deepseekImageMatrix"]!.AsArray();
    Assert.Equal(63, dsMatrix.Count);
    using (var dummyClient = new HttpClient(new DelegateHandler((_, _) => throw new InvalidOperationException("local only"))))
    {
      foreach (var item in dsMatrix)
      {
        var row = item!.AsObject();
        var cfg = row["config"]!.AsObject();
        var img = row["img"]!.AsObject();
        var expected = row["estimate"]!.AsObject();
        var provider = new ChatCompletions(dummyClient, new ConfigurationBuilder().Build(), "deepseek", BuildOptions(cfg, null, _ => { }));
        var actual = provider.EstimateImageInputTokens(new ImageInputSize(img["model"]!.GetValue<string>(), img["mediaType"]!.GetValue<string>()));
        Assert.Equal(expected["known"]!.GetValue<bool>(), actual.Known);
        if (expected["known"]!.GetValue<bool>())
          Assert.Equal(expected["upperBoundTokens"]!.GetValue<double>(), actual.UpperBoundTokens);
        else
          Assert.Null(actual.UpperBoundTokens);
      }
    }

    // 3. Constructor & validation errors
    var validationErrors = published["validationErrors"]!.AsObject();
    using (var dummyClient = new HttpClient(new DelegateHandler((_, _) => throw new InvalidOperationException("should not send"))))
    {
      var mmProvider = new ChatCompletions(dummyClient, new ConfigurationBuilder().Build(), "minimax", new ChatProviderOptions(ApiKey: "k", BaseUrl: "http://127.0.0.1:39999"));
      var mmEx = await Assert.ThrowsAsync<InvalidOperationException>(async () =>
      {
        await foreach (var _ in mmProvider.ChatAsync(new JsonObject
        {
          ["model"] = "minimax-m5",
          ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = "hi" })
        }))
        {
        }
      });
      Assert.Equal(validationErrors["minimax-unknown-m5"]!.GetValue<string>(), mmEx.Message);

      var msNegEx = Assert.Throws<ArgumentOutOfRangeException>(() =>
        new ChatCompletions(dummyClient, new ConfigurationBuilder().Build(), "moonshot", new ChatProviderOptions(ApiKey: "k", RateLimitRetries: -1)));
      Assert.Contains(validationErrors["moonshot-negative-retries"]!.GetValue<string>(), msNegEx.Message, StringComparison.Ordinal);

      var msSigProvider = new ChatCompletions(dummyClient, new ConfigurationBuilder().Build(), "moonshot", new ChatProviderOptions(ApiKey: "k", RetryUntilAborted: true));
      var msSigEx = await Assert.ThrowsAsync<ArgumentException>(async () =>
      {
        await foreach (var _ in msSigProvider.ChatAsync(new JsonObject
        {
          ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = "hi" })
        }))
        {
        }
      });
      Assert.Equal(validationErrors["moonshot-until-aborted-no-signal"]!.GetValue<string>(), msSigEx.Message);
    }

    // 4. All 54 rich cases across all 7 providers (chat completions + Responses API + retries + quota + errors)
    var cases = published["cases"]!.AsArray();
    Assert.Equal(54, cases.Count);
    foreach (var item in cases)
    {
      var testCase = item!.AsObject();
      var caseId = testCase["id"]!.GetValue<string>();
      var name = testCase["name"]!.GetValue<string>();
      var handler = new ScriptedHandler(testCase["responses"]!.AsArray());
      using var client = new HttpClient(handler);
      var rateLimits = new JsonArray();
      var providerWaits = new JsonArray();
      var httpErrors = new JsonArray();

      var opts = BuildOptions(testCase["config"]!.AsObject(), testCase["env"] as JsonObject, evt => rateLimits.Add(ToJson(evt)));
      var provider = new ChatCompletions(client, new ConfigurationBuilder().Build(), name, opts);

      var hooks = new ChatCallHooks(
        OnProviderWait: evt => providerWaits.Add(ToJson(evt)),
        OnProviderHttpError: (status, detail) => httpErrors.Add(new JsonObject { ["status"] = status, ["detail"] = detail }));

      using var cts = testCase["useSignal"]?.GetValue<bool>() == true ? new CancellationTokenSource() : null;
      var cancel = cts?.Token ?? CancellationToken.None;

      var events = new JsonArray();
      await foreach (var evt in provider.ChatAsync(testCase["options"]!.AsObject(), hooks, cancel))
        events.Add(evt);

      Assert.True(JsonNode.DeepEquals(testCase["requests"], handler.Requests), $"{caseId} requests:\nexpected: {testCase["requests"]}\nactual:   {handler.Requests}");
      Assert.True(JsonNode.DeepEquals(testCase["events"], events), $"{caseId} events:\nexpected: {testCase["events"]}\nactual:   {events}");
      Assert.True(JsonNode.DeepEquals(testCase["rateLimits"], rateLimits), $"{caseId} rateLimits:\nexpected: {testCase["rateLimits"]}\nactual:   {rateLimits}");
      Assert.True(JsonNode.DeepEquals(testCase["providerWaits"], providerWaits), $"{caseId} providerWaits:\nexpected: {testCase["providerWaits"]}\nactual:   {providerWaits}");
      Assert.True(JsonNode.DeepEquals(testCase["httpErrors"], httpErrors), $"{caseId} httpErrors:\nexpected: {testCase["httpErrors"]}\nactual:   {httpErrors}");
    }
  }

  [Fact]
  public async Task MoonshotK3EffortLevels()
  {
    // kimi-k3.2-flash adds medium and xhigh to the three levels of the other Kimi K3 ids, on both
    // transports. Only a level the model documents is sent: Moonshot answers an undocumented one with
    // 200 and ignores it, so the turn would run at the upstream default, max. The allow-list is read
    // from the CATALOG id although the wire carries the mapped one.
    var cases = new (string Model, string Effort, string? Sent)[]
    {
      ("kimi-k3.2-flash", "low", "low"),
      ("kimi-k3.2-flash", "medium", "medium"),
      ("kimi-k3.2-flash", "high", "high"),
      ("kimi-k3.2-flash", "xhigh", "xhigh"),
      ("kimi-k3.2-flash", "max", "max"),
      ("kimi-k3.1-pro", "medium", null),
      ("kimi-k3.1-pro-highspeed", "xhigh", null),
      ("kimi-k3", "medium", null)
    };
    var cfg = new JsonObject
    {
      ["apiKey"] = "cs-fixture",
      ["baseUrl"] = "https://api.moonshot.ai",
      ["defaultModel"] = "kimi-k3.1-pro-highspeed",
      ["maxTokens"] = 64,
      ["modelMap"] = new JsonObject { ["kimi-k3.2-flash"] = "cs-upstream" }
    };
    const string chatReply = "{\"id\":\"cs\",\"choices\":[{\"message\":{\"role\":\"assistant\",\"content\":\"ok\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":1}}";
    const string searchReply = "{\"id\":\"cs\",\"status\":\"completed\",\"output\":[],\"usage\":{\"input_tokens\":5,\"output_tokens\":1}}";
    foreach (var search in new[] { false, true })
    {
      foreach (var (model, effort, sent) in cases)
      {
        var handler = new ScriptedHandler(new JsonArray(new JsonObject { ["payload"] = search ? searchReply : chatReply }));
        using var client = new HttpClient(handler);
        var provider = new ChatCompletions(client, new ConfigurationBuilder().Build(), "moonshot", BuildOptions(cfg, null, _ => { }));
        var options = new JsonObject
        {
          ["requestId"] = "cs-moonshot-effort",
          ["model"] = model,
          ["stream"] = false,
          ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = "hi" }),
          ["thinking"] = new JsonObject { ["type"] = "enabled", ["budgetTokens"] = 8000, ["effort"] = effort }
        };
        if (search) options["serverTools"] = new JsonArray(new JsonObject { ["type"] = "web_search", ["name"] = "search" });
        await foreach (var _ in provider.ChatAsync(options))
        {
        }

        var request = Assert.Single(handler.Requests)!;
        Assert.Equal(search ? "https://api.moonshot.ai/v1/responses" : "https://api.moonshot.ai/v1/chat/completions", request["url"]!.GetValue<string>());
        var body = request["body"]!;
        Assert.Equal(model == "kimi-k3.2-flash" ? "cs-upstream" : model, body["model"]!.GetValue<string>());
        JsonNode? got = search ? body["reasoning"]?["effort"] : body["reasoning_effort"];
        Assert.True(JsonNode.DeepEquals(sent is null ? null : JsonValue.Create(sent), got), $"{model} {effort} (search={search}): {body.ToJsonString()}");
      }
    }
  }

  [Fact]
  public async Task DeepseekStreamStallWatchdogsAndCallerAbort()
  {
    // 1. before_content stall (dripping keep-alive, no content) -> retries once and recovers
    {
      int attemptCount = 0;
      var stalls = new List<AiStreamStallEvent>();
      using var client = new HttpClient(new DelegateHandler((_, _) =>
      {
        attemptCount++;
        if (attemptCount == 1)
        {
          return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
          {
            Content = new StreamContent(new HangingAfterChunksStream([Encoding.UTF8.GetBytes(": keep-alive\n\n")]))
          });
        }
        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
          Content = new StringContent(
            "data: {\"choices\":[{\"delta\":{\"content\":\"recovered\"}}]}\n\n" +
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":1}}\n\n" +
            "data: [DONE]\n\n")
        });
      }));
      var provider = new ChatCompletions(
        client,
        new ConfigurationBuilder().Build(),
        "deepseek",
        new ChatProviderOptions(
          ApiKey: "fixture",
          BaseUrl: "http://127.0.0.1:39999",
          FirstTokenTimeoutMs: 40,
          StreamSilenceTimeoutMs: 200,
          OnStreamStall: stalls.Add));

      var events = new JsonArray();
      await foreach (var evt in provider.ChatAsync(new JsonObject
      {
        ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = "hi" })
      }))
      {
        events.Add(evt);
      }

      Assert.Equal(2, attemptCount);
      var stall = Assert.Single(stalls);
      Assert.Equal("before_content", stall.Phase);
      Assert.True(stall.WillRetry);
      Assert.Equal(0, stall.StreamedChars);
      Assert.Equal(1, stall.KeepAlives);
      Assert.Contains(events, e => e!["type"]?.ToString() == "text" && e["content"]?.ToString() == "recovered");
      Assert.Equal("done", events[^1]!["type"]?.ToString());
    }

    // 2. after_content stall -> does NOT retry, emits error after partial text
    {
      int attemptCount = 0;
      var stalls = new List<AiStreamStallEvent>();
      using var client = new HttpClient(new DelegateHandler((_, _) =>
      {
        attemptCount++;
        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
          Content = new StreamContent(new HangingAfterChunksStream([
            Encoding.UTF8.GetBytes("data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\n")
          ]))
        });
      }));
      var provider = new ChatCompletions(
        client,
        new ConfigurationBuilder().Build(),
        "deepseek",
        new ChatProviderOptions(
          ApiKey: "fixture",
          BaseUrl: "http://127.0.0.1:39999",
          FirstTokenTimeoutMs: 200,
          StreamSilenceTimeoutMs: 40,
          OnStreamStall: stalls.Add));

      var events = new JsonArray();
      await foreach (var evt in provider.ChatAsync(new JsonObject
      {
        ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = "hi" })
      }))
      {
        events.Add(evt);
      }

      Assert.Equal(1, attemptCount);
      var stall = Assert.Single(stalls);
      Assert.Equal("after_content", stall.Phase);
      Assert.False(stall.WillRetry);
      Assert.Equal(5, stall.StreamedChars);
      Assert.Equal("text", events[0]!["type"]?.ToString());
      Assert.Equal("error", events[^1]!["type"]?.ToString());
    }

    // 3. Caller cancellation rethrows while provider timeout yields sanitized error
    {
      using var slowClient = new HttpClient(new DelegateHandler(async (_, ct) =>
      {
        await Task.Delay(Timeout.Infinite, ct);
        return new HttpResponseMessage(HttpStatusCode.OK);
      }));
      var provider = new ChatCompletions(
        slowClient,
        new ConfigurationBuilder().Build(),
        "openai",
        new ChatProviderOptions(ApiKey: "k", BaseUrl: "http://127.0.0.1:39999"));
      using var cts = new CancellationTokenSource(25);
      await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
      {
        await foreach (var _ in provider.ChatAsync(new JsonObject
        {
          ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = "hi" })
        }, cts.Token))
        {
        }
      });

      var timedOutProvider = new ChatCompletions(
        slowClient,
        new ConfigurationBuilder().Build(),
        "openai",
        new ChatProviderOptions(ApiKey: "k", BaseUrl: "http://127.0.0.1:39999", TimeoutMs: 25));
      var events = new JsonArray();
      await foreach (var evt in timedOutProvider.ChatAsync(new JsonObject
      {
        ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = "hi" })
      }))
      {
        events.Add(evt);
      }
      var err = Assert.Single(events)!.AsObject();
      Assert.Equal("error", err["type"]?.ToString());
      Assert.Equal("AI service error. Please try again.", err["message"]?.ToString());
      Assert.Equal("ai.error.apiError", err["errorKey"]?.ToString());
    }
  }

  [Fact]
  public async Task AlibabaDashscopeEnvConfigResolution()
  {
    string? seenUrl = null;
    string? seenAuth = null;
    using var client = new HttpClient(new DelegateHandler((req, _) =>
    {
      seenUrl = req.RequestUri!.ToString();
      seenAuth = req.Headers.Authorization?.ToString();
      return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
      {
        Content = new StringContent("""{"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1}}""")
      });
    }));

    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
      ["DASHSCOPE_API_KEY"] = "ds-key",
      ["DASHSCOPE_BASE_URL"] = "http://127.0.0.1:39999/openai",
      ["DASHSCOPE_COMPLETIONS_PATH"] = "/chat/completions"
    }).Build();
    var provider = new ChatCompletions(client, config, "alibaba");
    var events = new JsonArray();
    await foreach (var evt in provider.ChatAsync(new JsonObject
    {
      ["stream"] = false,
      ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = "hi" })
    }))
    {
      events.Add(evt);
    }

    Assert.Equal("http://127.0.0.1:39999/openai/chat/completions", seenUrl);
    Assert.Equal("Bearer ds-key", seenAuth);
    Assert.Equal("text", events[0]!["type"]?.ToString());
  }
}
