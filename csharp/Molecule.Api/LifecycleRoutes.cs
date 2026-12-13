using System.Text.Json;
using System.Text.Json.Serialization;
using Molecule.Core;

namespace Molecule.Api;

public sealed record ExpressLifecycleOptions(
  IProcessLifecycle? Provider = null,
  IClosableServer? Server = null,
  bool MountRoutes = true,
  Func<HttpRequest, IReadOnlyDictionary<string, string>?>? DrainingResponseHeaders = null,
  bool WireProvider = true,
  bool InstallSignalHandlers = true,
  int? DrainTimeoutMs = null,
  double? FlipWaitMs = null,
  Action<int>? Exit = null,
  string[]? Signals = null,
  LifecycleLogger? Logger = null,
  Bonds? Bonds = null,
  Func<string, string?>? Environment = null,
  TimeProvider? Time = null);

public sealed class ExpressLifecycleHandle
{
  private readonly Func<IClosableServer, GracefulShutdownHandle> attach;
  private GracefulShutdownHandle? shutdown;

  public IProcessLifecycle Provider { get; }
  public Func<HttpContext, RequestDelegate, Task> Middleware { get; }

  internal ExpressLifecycleHandle(
    IProcessLifecycle provider,
    Func<HttpContext, RequestDelegate, Task> middleware,
    Func<IClosableServer, GracefulShutdownHandle> attach)
  {
    Provider = provider;
    Middleware = middleware;
    this.attach = attach;
  }

  public void MarkReady() => Provider.MarkReady();

  public void AttachServer(IClosableServer server)
  {
    shutdown?.Uninstall();
    shutdown = attach(server);
  }

  public Task Stop(string? signal = null) => shutdown?.Stop(signal) ?? Task.CompletedTask;

  public void Uninstall() => shutdown?.Uninstall();
}

public static class LifecycleRoutes
{
  private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };

  public static void ApplyDrainingResponseHeaders(
    IProcessLifecycle provider,
    HttpResponse response,
    IReadOnlyDictionary<string, string>? headers = null)
  {
    if (!provider.IsDraining()) return;
    if (headers != null)
      foreach (var pair in headers)
        response.Headers[pair.Key] = pair.Value;
    if (response.HttpContext?.Request.Protocol is null or "" or "HTTP/1.1")
      response.Headers.Connection = "close";
  }

  public static Func<HttpContext, RequestDelegate, Task> CreateDrainHeaderMiddleware(IProcessLifecycle provider) =>
    async (context, next) =>
    {
      ApplyDrainingResponseHeaders(provider, context.Response);
      await next(context);
    };

  public static Func<HttpContext, RequestDelegate, Task> CreateLifecycleMiddleware(IProcessLifecycle provider) =>
    async (context, next) =>
    {
      if (context.Request.Path.Value is "/health/live" or "/health/ready")
      {
        ApplyDrainingResponseHeaders(provider, context.Response);
        await next(context);
        return;
      }
      var release = provider.BeginRequest();
      var abort = context.RequestAborted.Register(release);
      context.Response.OnCompleted(() => { abort.Dispose(); release(); return Task.CompletedTask; });
      ApplyDrainingResponseHeaders(provider, context.Response);
      try { await next(context); }
      finally { abort.Dispose(); release(); }
    };

  public static void MountLifecycleRoutes(
    this IEndpointRouteBuilder app,
    IProcessLifecycle provider,
    Func<HttpRequest, IReadOnlyDictionary<string, string>?>? drainingResponseHeaders = null)
  {
    app.MapGet("/health/live", async (HttpContext context) =>
    {
      var report = await provider.IsLive();
      context.Response.Headers.CacheControl = "no-store";
      return Results.Json(new { status = report.Live ? "live" : "not_live", report.UptimeMs, report.Checks }, Json, statusCode: report.Live ? 200 : 503);
    });
    app.MapGet("/health/ready", async (HttpContext context) =>
    {
      var report = await provider.IsReady();
      context.Response.Headers.CacheControl = "no-store";
      if (report.Draining)
        ApplyDrainingResponseHeaders(provider, context.Response, drainingResponseHeaders?.Invoke(context.Request));
      return Results.Json(new { status = report.Ready ? "ready" : report.Draining ? "draining" : "not_ready", report.State, report.Warm, report.InFlightRequests, report.Checks }, Json, statusCode: report.Ready ? 200 : 503);
    });
  }

  public static ExpressLifecycleHandle InstallExpressLifecycle(this WebApplication app, ExpressLifecycleOptions? options = null)
  {
    options ??= new();
    var bonds = options.Bonds ?? app.Services.GetService<Bonds>();
    var provider = options.Provider
      ?? bonds?.Get<IProcessLifecycle>("process-lifecycle")
      ?? new LifecycleProvider(options.Time ?? app.Services.GetService<TimeProvider>(), logger: options.Logger);
    if (options.WireProvider)
      app.Services.GetRequiredService<ProcessLifecycle>().SetProvider(provider);

    var middleware = CreateLifecycleMiddleware(provider);
    app.Use(middleware);
    if (options.MountRoutes)
      app.MountLifecycleRoutes(provider, options.DrainingResponseHeaders);

    var handle = new ExpressLifecycleHandle(provider, middleware, server =>
      LifecycleShutdown.InstallGracefulShutdown(new GracefulShutdownOptions(
        Server: server,
        Provider: provider,
        DrainTimeoutMs: options.DrainTimeoutMs,
        FlipWaitMs: options.FlipWaitMs,
        Exit: options.Exit,
        Signals: options.InstallSignalHandlers ? options.Signals : Array.Empty<string>(),
        Logger: options.Logger,
        Bonds: bonds,
        Environment: options.Environment,
        Time: options.Time ?? app.Services.GetService<TimeProvider>())));

    if (options.Server != null) handle.AttachServer(options.Server);
    return handle;
  }

  public static void InstallLifecycle(this WebApplication app, IProcessLifecycle provider, Func<HttpRequest, IReadOnlyDictionary<string, string>>? drainingHeaders = null, bool wireProvider = true) =>
    app.InstallExpressLifecycle(new ExpressLifecycleOptions(
      Provider: provider,
      DrainingResponseHeaders: drainingHeaders == null ? null : req => drainingHeaders(req),
      WireProvider: wireProvider));
}

public sealed class LifecycleHosting : IHostedLifecycleService
{
  private readonly IProcessLifecycle provider;
  private readonly Bonds? bonds;
  private readonly Func<string, string?>? environment;
  private readonly double? explicitFlipWaitMs;
  private readonly int? explicitDrainTimeoutMs;
  private readonly LifecycleLogger logger;
  private readonly TimeProvider clock;
  private bool initialized;
  private double resolvedFlipWaitMs;

  public LifecycleHosting(
    IProcessLifecycle provider,
    Bonds? bonds = null,
    Func<string, string?>? environment = null,
    double? flipWaitMs = null,
    int? drainTimeoutMs = null,
    LifecycleLogger? logger = null,
    TimeProvider? time = null)
  {
    this.provider = provider;
    this.bonds = bonds;
    this.environment = environment;
    explicitFlipWaitMs = flipWaitMs;
    explicitDrainTimeoutMs = drainTimeoutMs;
    this.logger = logger ?? LifecycleLogger.Default;
    clock = time ?? TimeProvider.System;
  }

  public Task StartingAsync(CancellationToken cancel)
  {
    var declaration = LifecycleShutdown.ResolveHealthcheckDeclaration(bonds, environment);
    resolvedFlipWaitMs = LifecycleShutdown.ResolveFlipWaitMs(explicitFlipWaitMs, declaration, bonds, environment);
    initialized = true;
    if (LifecycleShutdown.CheckHealthcheckConsistency(declaration, resolvedFlipWaitMs) is { } warning)
      logger.Warn(warning);
    return Task.CompletedTask;
  }

  public Task StartAsync(CancellationToken cancel) => Task.CompletedTask;

  public Task StartedAsync(CancellationToken cancel)
  {
    provider.MarkReady();
    return Task.CompletedTask;
  }

  public async Task StoppingAsync(CancellationToken cancel)
  {
    provider.StartDraining("shutdown");
    logger.Info($"Draining before shutdown (shutdown): {provider.InFlightRequests()} request(s) in flight.");
    try
    {
      await provider.RunDrainHooks("shutdown").WaitAsync(cancel);
    }
    catch (Exception error) when (error is not OperationCanceledException)
    {
      logger.Error("Drain hooks failed; the load-balancer flip window still runs.", new { error });
    }
    var flipWait = initialized
      ? resolvedFlipWaitMs
      : LifecycleShutdown.ResolveFlipWaitMs(explicitFlipWaitMs, bonds: bonds, environment: environment);
    if (flipWait > 0)
      await Task.Delay(TimeSpan.FromMilliseconds(flipWait), clock, cancel);
    var drainTimeoutMs = (int)Math.Max(
      0,
      explicitDrainTimeoutMs ?? LifecycleShutdown.ResolveLifecycleNumber("SHUTDOWN_TIMEOUT_MS", LifecycleShutdown.DefaultDrainTimeoutMs, bonds, environment));
    var drained = await provider.WaitForRequestsToDrain(drainTimeoutMs).WaitAsync(cancel);
    if (!drained)
      logger.Warn($"Drain timed out after {drainTimeoutMs}ms with {provider.InFlightRequests()} request(s) still open — closing connections.");
  }

  public Task StopAsync(CancellationToken cancel) => Task.CompletedTask;

  public Task StoppedAsync(CancellationToken cancel) => provider.RunShutdownHooks("shutdown").WaitAsync(cancel);
}
