using System.Text.Json;
using System.Text.Json.Serialization;
using Molecule.Core;

namespace Molecule.Api;

public static class LifecycleRoutes
{
  private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
  public static void InstallLifecycle(this WebApplication app, IProcessLifecycle provider, Func<HttpRequest, IReadOnlyDictionary<string, string>>? drainingHeaders = null, bool wireProvider = true)
  {
    if (wireProvider) app.Services.GetRequiredService<ProcessLifecycle>().SetProvider(provider);
    app.Use(async (context, next) =>
    {
      if (provider.IsDraining() && context.Request.Protocol == "HTTP/1.1") context.Response.Headers.Connection = "close";
      if (context.Request.Path.Value is not ("/health/live" or "/health/ready"))
      {
        var release = provider.BeginRequest();
        var abort = context.RequestAborted.Register(release);
        context.Response.OnCompleted(() => { abort.Dispose(); release(); return Task.CompletedTask; });
      }
      await next(context);
    });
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
      {
        if (drainingHeaders != null) foreach (var pair in drainingHeaders(context.Request)) context.Response.Headers[pair.Key] = pair.Value;
        if (context.Request.Protocol == "HTTP/1.1") context.Response.Headers.Connection = "close";
      }
      return Results.Json(new { status = report.Ready ? "ready" : report.Draining ? "draining" : "not_ready", report.State, report.Warm, report.InFlightRequests, report.Checks }, Json, statusCode: report.Ready ? 200 : 503);
    });
  }
}

public sealed class LifecycleHosting(IProcessLifecycle provider) : IHostedLifecycleService
{
  public Task StartingAsync(CancellationToken cancel) => Task.CompletedTask;
  public Task StartAsync(CancellationToken cancel) => Task.CompletedTask;
  public Task StartedAsync(CancellationToken cancel) { provider.MarkReady(); return Task.CompletedTask; }
  public Task StoppingAsync(CancellationToken cancel)
  {
    provider.StartDraining("shutdown");
    return provider.RunDrainHooks("shutdown").WaitAsync(cancel);
  }
  public Task StopAsync(CancellationToken cancel) => Task.CompletedTask;
  public Task StoppedAsync(CancellationToken cancel) => provider.RunShutdownHooks("shutdown").WaitAsync(cancel);
}
