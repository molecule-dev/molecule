using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public static class WebhookTransport
{
  public static bool IsPrivateAddress(string ip) => !IPAddress.TryParse(ip, out var address) || IsPrivate(address);
  static bool IsPrivate(IPAddress address)
  {
    if (address.IsIPv4MappedToIPv6) return IsPrivate(address.MapToIPv4());
    var bytes = address.GetAddressBytes();
    if (bytes.Length == 4) return bytes[0] is 0 or 10 or 127 or >= 224 || bytes is [169, 254, _, _] or [172, >= 16 and <= 31, _, _] or [192, 168, _, _] or [100, >= 64 and <= 127, _, _];
    if (bytes.AsSpan(0, 12).IndexOfAnyExcept((byte)0) < 0) return IsPrivate(address.MapToIPv4());
    return address.IsIPv6LinkLocal || address.IsIPv6UniqueLocal || address.IsIPv6Multicast || IPAddress.IsLoopback(address) || address.Equals(IPAddress.IPv6Any);
  }
  public static Uri Validate(string raw)
  {
    if (!Uri.TryCreate(raw, UriKind.Absolute, out var uri)) throw new ArgumentException("Invalid URL");
    if (uri.Scheme is not ("https" or "http")) throw new ArgumentException("Only http(s) URLs are allowed");
    if (IPAddress.TryParse(uri.IdnHost, out var address) && IsPrivate(address)) throw new ArgumentException("URL targets a private/internal address (blocked)");
    if (uri.UserInfo != "") throw new ArgumentException("URL must not contain credentials.");
    return uri;
  }
  public static HttpMessageHandler CreateHandler() => new SocketsHttpHandler
  {
    AllowAutoRedirect = false,
    UseProxy = false,
    UseCookies = false,
    ConnectCallback = async (context, cancel) =>
    {
      var endpoint = context.DnsEndPoint;
      var addresses = await Dns.GetHostAddressesAsync(endpoint.Host, cancel);
      if (addresses.Length == 0 || addresses.Any(IsPrivate)) throw new HttpRequestException("Refusing to connect to a private/internal address (SSRF)");
      var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
      try
      {
        await socket.ConnectAsync(addresses, endpoint.Port, cancel);
        return new NetworkStream(socket, ownsSocket: true);
      }
      catch { socket.Dispose(); throw; }
    }
  };
}

public sealed record WebhookOptions(bool Queued = false, int Timeout = 30000, int? RetryCount = null, int RetryDelay = 1000, int MaxDelay = 60000, int Concurrency = 10, string SignatureHeader = "x-webhook-signature");
public sealed class WebhookDelivery(HttpClient client, WebhookOptions options) : IWebhookProvider, IAsyncDisposable
{
  sealed record Registration(string Id, string Url, string[] Events, string Secret, int Retries, Dictionary<string, string> Headers, DateTime CreatedAt)
  {
    public JsonElement View() => JsonSerializer.SerializeToElement(new { id = Id, url = Url, events = Events, secret = Secret, active = true, createdAt = CreatedAt });
  }
  sealed record Job(string Id, string WebhookId, string Event, JsonElement Payload, string? Key, DateTime CreatedAt);
  sealed record Delivery(Job Job, int Status, long Duration, DateTime CreatedAt)
  {
    public bool Success => Status is >= 200 and < 300;
    public JsonElement Result() => JsonSerializer.SerializeToElement(new { webhookId = Job.WebhookId, deliveryId = Job.Id, status = Status, success = Success, duration = Duration });
    public JsonElement View()
    {
      var data = JsonSerializer.SerializeToNode(new { id = Job.Id, webhookId = Job.WebhookId, @event = Job.Event, payload = Job.Payload, status = Status, success = Success, duration = Duration, createdAt = CreatedAt })!;
      if (Job.Key != null) data["deliveryKey"] = Job.Key;
      return JsonSerializer.SerializeToElement(data);
    }
  }
  readonly object gate = new();
  readonly OrderedDictionary<string, Registration> registrations = [];
  readonly OrderedDictionary<string, Delivery> deliveries = [];
  readonly SemaphoreSlim capacity = new(Math.Max(1, options.Concurrency));
  readonly HashSet<Task> pending = [];
  readonly CancellationTokenSource stop = new();
  static readonly JsonSerializerOptions Relaxed = new() { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
  static string Id() => Guid.NewGuid().ToString();
  static DateTime Now() => DateTimeOffset.FromUnixTimeMilliseconds(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()).UtcDateTime;
  public Task<JsonElement> Register(string url, string[] events, JsonElement? options = null)
  {
    var opts = options?.Deserialize<JsonObject>();
    var reg = new Registration(Id(), url, [.. events], opts?["secret"]?.ToString() ?? Id(), opts?["retryCount"]?.GetValue<int>() ?? DefaultRetry, opts?["headers"]?.Deserialize<Dictionary<string, string>>() ?? new(), Now());
    lock (gate) registrations.Add(reg.Id, reg);
    return Task.FromResult(reg.View());
  }
  int DefaultRetry => options.RetryCount ?? (options.Queued ? 5 : 3);
  public Task Unregister(string webhookId)
  {
    lock (gate) if (!registrations.Remove(webhookId)) throw new InvalidOperationException($"Webhook \"{webhookId}\" does not exist.");
    return Task.CompletedTask;
  }
  public Task<JsonElement[]> List() { lock (gate) return Task.FromResult(registrations.Values.Select(r => r.View()).ToArray()); }
  public Task<JsonElement[]> GetDeliveryLog(string webhookId, JsonElement? options = null)
  {
    var opts = options?.Deserialize<JsonObject>();
    var start = opts?["offset"]?.GetValue<int>() ?? 0;
    var limit = opts?["limit"]?.GetValue<int>() ?? 50;
    lock (gate)
    {
      var rows = deliveries.Values.Where(d => d.Job.WebhookId == webhookId).OrderByDescending(d => d.CreatedAt).ToArray();
      int Index(int i) => i < 0 ? Math.Max(0, rows.Length + i) : Math.Min(i, rows.Length);
      return Task.FromResult(rows.Skip(Index(start)).Take(Index(start + limit) - Index(start)).Select(d => d.View()).ToArray());
    }
  }
  async Task<Delivery> Deliver(Job job, Registration? reg)
  {
    if (reg == null) return new(job, 0, 0, job.CreatedAt);
    var body = JsonSerializer.SerializeToUtf8Bytes(job.Payload, Relaxed);
    string signature = Convert.ToHexStringLower(HMACSHA256.HashData(Encoding.UTF8.GetBytes(reg.Secret), body));
    var fields = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) { ["content-type"] = "application/json", ["x-webhook-event"] = job.Event, [options.SignatureHeader] = signature };
    if (job.Key != null) fields["x-webhook-delivery-id"] = job.Key;
    foreach (var (key, value) in reg.Headers) fields[key] = value;
    var timer = System.Diagnostics.Stopwatch.StartNew();
    int status = 0;
    try
    {
      using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
      timeout.CancelAfter(options.Timeout);
      using var request = new HttpRequestMessage(HttpMethod.Post, WebhookTransport.Validate(reg.Url)) { Content = new ByteArrayContent(body) };
      foreach (var (key, value) in fields)
      {
        if (key.StartsWith("content-", StringComparison.OrdinalIgnoreCase)) request.Content.Headers.Add(key, value); else request.Headers.Add(key, value);
      }
      using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
      status = (int)response.StatusCode;
    }
    catch (Exception e) when (e is OperationCanceledException or HttpRequestException or ArgumentException or FormatException or IOException or InvalidOperationException) { }
    return new(job, status, timer.ElapsedMilliseconds, options.Queued ? job.CreatedAt : Now());
  }
  async Task<JsonElement> Direct(Job job, Registration reg, int retries)
  {
    for (int attempt = 0; ; attempt++)
    {
      var delivery = await Deliver(job, reg);
      lock (gate) deliveries.Add(job.Id, delivery);
      if (delivery.Success || attempt >= retries) return delivery.Result();
      await Task.Delay(options.RetryDelay, stop.Token);
      job = job with { Id = Id() };
    }
  }
  async Task Process(Job job)
  {
    await Task.Yield();
    await capacity.WaitAsync(stop.Token);
    try
    {
      int max;
      lock (gate) max = registrations.GetValueOrDefault(job.WebhookId)?.Retries ?? 0;
      for (int attempt = 0; ; attempt++)
      {
        Registration? reg;
        lock (gate) reg = registrations.GetValueOrDefault(job.WebhookId);
        var delivery = await Deliver(job, reg);
        if (delivery.Success || attempt >= max)
        {
          lock (gate) deliveries.Add(job.Id, delivery);
          return;
        }
        await Task.Delay((int)Math.Min(options.MaxDelay, options.RetryDelay * Math.Pow(2, attempt)), stop.Token);
      }
    }
    finally { capacity.Release(); }
  }
  Task<JsonElement> Enqueue(Job job)
  {
    var task = Process(job);
    lock (gate) pending.Add(task);
    _ = task.ContinueWith(done => { lock (gate) pending.Remove(done); }, TaskScheduler.Default);
    return Task.FromResult(new Delivery(job, 202, 0, job.CreatedAt).Result());
  }
  public Task<JsonElement[]> Dispatch(string @event, JsonElement payload)
  {
    Registration[] matching;
    lock (gate) matching = registrations.Values.Where(r => r.Events.Contains(@event)).ToArray();
    return Task.WhenAll(matching.Select(reg =>
    {
      var job = new Job(Id(), reg.Id, @event, payload.Clone(), options.Queued ? null : Id(), Now());
      return options.Queued ? Enqueue(job) : Direct(job, reg, reg.Retries);
    }));
  }
  public Task<JsonElement> Retry(string deliveryId)
  {
    lock (gate)
    {
      if (!deliveries.TryGetValue(deliveryId, out var original)) throw new InvalidOperationException($"Delivery \"{deliveryId}\" does not exist.");
      if (!registrations.TryGetValue(original.Job.WebhookId, out var reg)) throw new InvalidOperationException($"Webhook \"{original.Job.WebhookId}\" no longer exists.");
      var job = original.Job with { Id = Id(), CreatedAt = Now() };
      return options.Queued ? Enqueue(job) : Direct(job, reg, 0);
    }
  }
  public async ValueTask DisposeAsync()
  {
    stop.Cancel();
    Task[] jobs;
    lock (gate) jobs = pending.ToArray();
    try { await Task.WhenAll(jobs); } catch (OperationCanceledException) { }
    capacity.Dispose(); stop.Dispose();
  }
}
