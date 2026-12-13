using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Api;

public sealed record TaggedError(int StatusCode, string ErrorKey, string Message);

public sealed class MoleculeTaggedException(int statusCode, string errorKey, string message) : Exception(message)
{
  public int StatusCode => statusCode;
  public string ErrorKey => errorKey;
}

public sealed record DefaultServerOptions(
  MiddlewareFlavor Flavor,
  Bonds Bonds,
  Func<Task>? Setup = null,
  Func<Task>? RunMigrations = null,
  Func<Task>? PostBondsSetup = null,
  Func<WebApplication, Task>? BeforeBodyParser = null,
  Func<WebApplication, Task>? PreApiRouter = null,
  Action<RouteGroupBuilder>? MountApi = null,
  bool Production = false,
  bool DisableLifecycle = false,
  ExpressLifecycleOptions? Lifecycle = null,
  TimeProvider? Clock = null);

public static class DefaultServer
{
  static readonly IReadOnlyDictionary<string, TaggedError> BodyParserClientErrors =
    new Dictionary<string, TaggedError>(StringComparer.Ordinal)
    {
      ["entity.parse.failed"] = new(400, "middleware.error.badRequest", "Bad request."),
      ["request.aborted"] = new(400, "middleware.error.badRequest", "Bad request."),
      ["entity.too.large"] = new(413, "middleware.error.payloadTooLarge", "The request is too large."),
      ["encoding.unsupported"] = new(415, "middleware.error.badRequest", "Unsupported content encoding."),
      ["charset.unsupported"] = new(415, "middleware.error.badRequest", "Unsupported charset."),
      ["FST_ERR_CTP_INVALID_JSON_BODY"] = new(400, "middleware.error.badRequest", "Bad request."),
      ["FST_ERR_CTP_EMPTY_JSON_BODY"] = new(400, "middleware.error.badRequest", "Bad request."),
      ["FST_ERR_CTP_BODY_TOO_LARGE"] = new(413, "middleware.error.payloadTooLarge", "The request is too large."),
      ["FST_ERR_CTP_INVALID_MEDIA_TYPE"] = new(415, "middleware.error.badRequest", "Unsupported media type."),
    };

  static readonly Lock HookGate = new();
  static readonly List<Func<object, Task>> ServerCreatedHooks = [];

  public static void RegisterServerCreatedHook(Func<object, Task> hook)
  {
    ArgumentNullException.ThrowIfNull(hook);
    lock (HookGate) ServerCreatedHooks.Add(hook);
  }

  public static async Task RunServerCreatedHooksAsync(object server)
  {
    Func<object, Task>[] snapshot;
    lock (HookGate)
    {
      snapshot = [.. ServerCreatedHooks];
      ServerCreatedHooks.Clear();
    }
    foreach (var hook in snapshot) await hook(server);
  }

  public static TaggedError? ClassifyTaggedError(object? error)
  {
    if (error is MoleculeTaggedException tagged)
      return new(tagged.StatusCode, tagged.ErrorKey, tagged.Message);
    if (error is PaymentException payment)
      return new(payment.StatusCode, payment.ErrorKey, payment.Message);
    if (error is BodyParserError bodyError)
    {
      if (!string.IsNullOrEmpty(bodyError.ErrorKey))
        return new(bodyError.StatusCode, bodyError.ErrorKey, bodyError.Message);
      if (!string.IsNullOrEmpty(bodyError.Type) && BodyParserClientErrors.TryGetValue(bodyError.Type, out var mapped))
        return mapped;
    }
    if (error is JsonObject obj)
    {
      if (obj["statusCode"]?.GetValueKind() == System.Text.Json.JsonValueKind.Number &&
          obj["errorKey"]?.GetValueKind() == System.Text.Json.JsonValueKind.String)
      {
        var msg = obj["message"]?.GetValueKind() == System.Text.Json.JsonValueKind.String
          ? obj["message"]!.GetValue<string>()
          : "Error";
        return new(obj["statusCode"]!.GetValue<int>(), obj["errorKey"]!.GetValue<string>(), msg);
      }
      if (obj["code"]?.GetValueKind() == System.Text.Json.JsonValueKind.String &&
          BodyParserClientErrors.TryGetValue(obj["code"]!.GetValue<string>(), out var codeMapped))
        return codeMapped;
      if (obj["type"]?.GetValueKind() == System.Text.Json.JsonValueKind.String &&
          BodyParserClientErrors.TryGetValue(obj["type"]!.GetValue<string>(), out var bodyMapped))
        return bodyMapped;
    }
    return null;
  }

  public static void ApplySecurityHeaders(HttpResponse response, bool production)
  {
    response.Headers["X-Content-Type-Options"] = "nosniff";
    response.Headers["X-Frame-Options"] = "DENY";
    response.Headers["X-XSS-Protection"] = "0";
    response.Headers["Referrer-Policy"] = "strict-origin-when-cross-origin";
    response.Headers["Content-Security-Policy"] = "frame-ancestors 'none'";
    if (production)
      response.Headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains; preload";
  }

  public static async Task WriteSanitizedErrorAsync(
    HttpContext context,
    object? error,
    Bonds? bonds = null,
    string source = "express")
  {
    if (!context.Response.HasStarted)
    {
      context.Response.Headers.Remove("Authorization");
      context.Response.Headers.Remove("Set-Cookie");
      context.Response.Headers.Remove("Content-Length");
    }
    if (error is string text && Regex.IsMatch(text, @"^Unauthorized\.?$"))
    {
      if (!context.Response.HasStarted)
      {
        context.Response.StatusCode = 401;
        context.Response.ContentType = "text/plain; charset=utf-8";
        await context.Response.WriteAsync(text);
      }
      return;
    }

    var tagged = ClassifyTaggedError(error);
    if (tagged != null)
    {
      if (!context.Response.HasStarted)
      {
        context.Response.StatusCode = tagged.StatusCode;
        await context.Response.WriteAsJsonAsync(new { error = tagged.Message, errorKey = tagged.ErrorKey });
      }
      return;
    }

    if (bonds != null)
    {
      try
      {
        var tracker = bonds.Get<IErrorTrackingProvider>("error-tracking");
        tracker?.CaptureException(error, new JsonObject
        {
          ["tags"] = new JsonObject { ["source"] = source },
          ["request"] = new JsonObject
          {
            ["method"] = context.Request.Method,
            ["url"] = context.Request.Path.Value + context.Request.QueryString.Value,
          },
        });
      }
      catch
      {
        // Error tracker failures must never replace the sanitized 500 response.
      }
    }

    if (!context.Response.HasStarted)
    {
      context.Response.StatusCode = 500;
      await context.Response.WriteAsJsonAsync(new { error = "Internal Server Error" });
    }
  }

  static string RequiredMiddlewareError(MiddlewareFlavor flavor) => flavor switch
  {
    MiddlewareFlavor.Hono => "Wire the Hono body parser, cookie parser, and CORS bonds before creating the server.",
    MiddlewareFlavor.Fastify => "Wire the Fastify body parser, cookie parser, and CORS bonds before creating the server.",
    MiddlewareFlavor.NestJs => "Wire the NestJS body parser, cookie parser, and CORS bonds before creating the server.",
    _ => "Wire the Express body parser, cookie parser, and CORS bonds before creating the server.",
  };

  public static async Task<ExpressLifecycleHandle?> ConfigureAsync(WebApplication app, DefaultServerOptions options)
  {
    var lifecycleEnabled = options.Flavor != MiddlewareFlavor.Hono && !options.DisableLifecycle;
    IProcessLifecycle? lifecycleProvider = null;
    if (lifecycleEnabled)
    {
      lifecycleProvider = options.Lifecycle?.Provider ?? new LifecycleProvider(options.Clock);
      options.Bonds.Bond("process-lifecycle", lifecycleProvider);
    }

    if (options.RunMigrations != null) await options.RunMigrations();
    if (options.Setup != null) await options.Setup();
    if (options.PostBondsSetup != null) await options.PostBondsSetup();

    var bodyParser = options.Bonds.Get<HttpMiddleware>("middleware:body-parser");
    var cookieParser = options.Bonds.Get<HttpMiddleware>("middleware:cookie-parser");
    var cors = options.Bonds.Get<HttpMiddleware>("middleware:cors");
    if (bodyParser == null || cookieParser == null || cors == null)
      throw new InvalidOperationException(RequiredMiddlewareError(options.Flavor));

    var source = options.Flavor switch
    {
      MiddlewareFlavor.Hono => "hono",
      MiddlewareFlavor.Fastify => "fastify",
      MiddlewareFlavor.NestJs => "nestjs",
      _ => "express",
    };

    app.Use(async (context, next) =>
    {
      ApplySecurityHeaders(context.Response, options.Production);
      try
      {
        await next();
      }
      catch (Exception ex)
      {
        await WriteSanitizedErrorAsync(context, ex, options.Bonds, source);
      }
    });

    ExpressLifecycleHandle? lifecycle = null;
    if (lifecycleProvider != null)
    {
      var lifecycleOptions = (options.Lifecycle ?? new ExpressLifecycleOptions()) with
      {
        Provider = lifecycleProvider,
        WireProvider = false,
        Bonds = options.Bonds,
        Time = options.Clock,
      };
      lifecycle = app.InstallExpressLifecycle(lifecycleOptions);
    }

    if (options.BeforeBodyParser != null || options.Flavor is MiddlewareFlavor.Fastify or MiddlewareFlavor.NestJs)
    {
      app.Use((ctx, next) => cors(ctx, c => next()));
      app.Use((ctx, next) => cookieParser(ctx, c => next()));
      if (options.BeforeBodyParser != null) await options.BeforeBodyParser(app);
      app.UseWhen(
        ctx => options.Flavor is not (MiddlewareFlavor.Fastify or MiddlewareFlavor.NestJs) ||
          ctx.Request.Path.StartsWithSegments("/api", StringComparison.OrdinalIgnoreCase),
        branch => branch.Use((ctx, next) => bodyParser(ctx, c => next())));
    }
    else
    {
      app.Use((ctx, next) => bodyParser(ctx, c => next()));
      app.Use((ctx, next) => cookieParser(ctx, c => next()));
      app.Use((ctx, next) => cors(ctx, c => next()));
    }

    if (options.PreApiRouter != null) await options.PreApiRouter(app);

    var clock = options.Clock ?? TimeProvider.System;
    app.MapGet("/health", () => Results.Json(new
    {
      status = "ok",
      timestamp = clock.GetUtcNow().ToString("O"),
    }));

    var api = app.MapGroup("/api");
    options.MountApi?.Invoke(api);

    return lifecycle;
  }
}
