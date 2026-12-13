using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class AnthropicTests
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

  private sealed class ScriptedHandler(JsonArray responses) : HttpMessageHandler
  {
    private int index;
    public JsonArray Requests { get; } = [];

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
      var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancel));
      string? beta = request.Headers.TryGetValues("anthropic-beta", out var betas) ? string.Join(",", betas) : null;
      Requests.Add(new JsonObject
      {
        ["url"] = request.RequestUri!.ToString(),
        ["body"] = body,
        ["version"] = Assert.Single(request.Headers.GetValues("anthropic-version")),
        ["requestId"] = Assert.Single(request.Headers.GetValues("X-Mol-Request-Id")),
        ["auth"] = request.Headers.Contains("x-api-key"),
        ["beta"] = beta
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

  [Fact]
  public async Task PublishedMessagesAndStreamingEvents()
  {
    var published = JsonNode.Parse(await Published.Run("anthropic.mjs"))!;

    foreach (var entry in published["toolIds"]!.AsArray())
    {
      var raw = entry![0]!.GetValue<string>();
      var expectedUse = entry[1]!.GetValue<string>();
      var expectedResult = entry[2]!.GetValue<string>();
      Assert.Equal(expectedUse, Anthropic.ToAnthropicToolId(raw));
      Assert.Equal(expectedResult, Anthropic.ToAnthropicToolId(raw));
    }

    using (var emptyClient = new HttpClient(new DelegateHandler((_, _) => throw new InvalidOperationException("should not send"))))
    {
      var emptyConfig = new ConfigurationBuilder().Build();
      var ex = Assert.Throws<InvalidOperationException>(() => Anthropic.Create(emptyClient, null, emptyConfig));
      Assert.Equal(published["missingKeyError"]!.GetValue<string>(), ex.Message);
    }

    var cases = published["cases"]!.AsArray();
    Assert.Equal(17, cases.Count);
    foreach (var item in cases)
    {
      var testCase = item!.AsObject();
      var caseId = testCase["id"]!.GetValue<string>();
      var cfg = testCase["config"]!.AsObject();
      var handler = new ScriptedHandler(testCase["responses"]!.AsArray());
      using var client = new HttpClient(handler);
      var rateLimits = new JsonArray();
      var provider = new Anthropic(
        client,
        new ConfigurationBuilder().Build(),
        new AnthropicOptions(
          ApiKey: cfg["apiKey"]?.GetValue<string>(),
          DefaultModel: cfg["defaultModel"]?.GetValue<string>(),
          MaxTokens: cfg["maxTokens"]?.GetValue<int>(),
          BaseUrl: cfg["baseUrl"]?.GetValue<string>(),
          OnRateLimit: evt => rateLimits.Add(ToJson(evt)),
          Delay: (_, ct) => { ct.ThrowIfCancellationRequested(); return Task.CompletedTask; },
          Jitter: () => 0));

      var events = new JsonArray();
      await foreach (var evt in provider.ChatAsync(testCase["options"]!.AsObject()))
        events.Add(evt);

      Assert.True(JsonNode.DeepEquals(testCase["requests"], handler.Requests), $"{caseId} requests:\nexpected: {testCase["requests"]}\nactual:   {handler.Requests}");
      Assert.True(JsonNode.DeepEquals(testCase["events"], events), $"{caseId} events:\nexpected: {testCase["events"]}\nactual:   {events}");
      Assert.True(JsonNode.DeepEquals(testCase["rateLimits"], rateLimits), $"{caseId} rateLimits:\nexpected: {testCase["rateLimits"]}\nactual:   {rateLimits}");
    }
  }

  [Fact]
  public async Task CallerAbortRethrowsWhileProviderTimeoutYieldsSanitizedError()
  {
    using var slowClient = new HttpClient(new DelegateHandler(async (_, ct) =>
    {
      await Task.Delay(Timeout.Infinite, ct);
      return new HttpResponseMessage(HttpStatusCode.OK);
    }));

    // Caller cancellation rethrows
    {
      var provider = new Anthropic(
        slowClient,
        new ConfigurationBuilder().Build(),
        new AnthropicOptions(ApiKey: "k", BaseUrl: "http://127.0.0.1:39999"));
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
    }

    // Provider-owned timeout yields sanitized error event
    {
      var provider = new Anthropic(
        slowClient,
        new ConfigurationBuilder().Build(),
        new AnthropicOptions(ApiKey: "k", BaseUrl: "http://127.0.0.1:39999", TimeoutMs: 25));
      var events = new JsonArray();
      await foreach (var evt in provider.ChatAsync(new JsonObject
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
}
