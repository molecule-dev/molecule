using Molecule.Api;
using Molecule.Core;

var builder = WebApplication.CreateBuilder(args);
var address = builder.Configuration["MOLECULE_LISTEN_ADDR"] ?? "127.0.0.1:4000";
if (builder.Configuration["urls"] is null) builder.WebHost.UseUrls($"http://{address}");
builder.Services.AddMolecule().AddProviders(builder.Configuration).AddDatabase(builder.Configuration);
builder.Services.AddSingleton<SessionPolicy>();
builder.Services.AddSingleton<CommentPolicies>();
builder.Services.AddScoped<Sessions>();
builder.Services.AddScoped<NotificationPreferences>();
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddDataProtection();
builder.Services.AddSingleton<RequestTelemetry>();
var corsConfig = new ConfigurationBuilder().AddConfiguration(builder.Configuration).AddInMemoryCollection(new Dictionary<string, string?> { ["NODE_ENV"] = builder.Environment.IsDevelopment() ? "development" : "production" }).Build();
var cors = new CorsDefaults(corsConfig);
builder.Services.AddCors(options => options.AddDefaultPolicy(policy => policy.SetIsOriginAllowed(cors.Allows).AllowCredentials().AllowAnyHeader().AllowAnyMethod().WithExposedHeaders(cors.ExposedHeaders.Split(", "))));
var installLifecycle = (builder.Configuration.GetSection("injected").Get<string[]>() ?? []).Contains("@molecule/api-process-lifecycle-express");
if (installLifecycle)
{
  builder.Services.AddBondFactory<IProcessLifecycle>("process-lifecycle", sp => new LifecycleProvider(sp.GetRequiredService<TimeProvider>()));
  builder.Services.AddHostedService(sp => new LifecycleHosting(sp.GetRequiredService<Bonds>().Require<IProcessLifecycle>("process-lifecycle"), sp.GetRequiredService<Bonds>(), key => builder.Configuration[key], time: sp.GetService<TimeProvider>()));
}
var app = builder.Build();
if (installLifecycle) app.InstallLifecycle(app.Services.GetRequiredService<ProcessLifecycle>().GetProvider(), wireProvider: false);
_ = app.Services.GetRequiredKeyedService<ISessionTokens>(new BondKey("jwt"));
var injected = builder.Configuration.GetSection("injected").Get<string[]>() ?? [];
if (installLifecycle && injected.Contains("@molecule/api-queue-redis")) RedisQueue.RegisterLifecycle(app.Services.GetRequiredService<ProcessLifecycle>(), () => (RedisQueue)app.Services.GetRequiredKeyedService<IMessageQueue>(new BondKey("queue")));
if (injected.Contains("@molecule/api-activity-capture")) app.Services.GetRequiredService<ActivityCapture>().Setup(key => app.Configuration[key]);
app.UseCors();
using (var scope = app.Services.CreateScope())
  await scope.ServiceProvider.GetRequiredService<Store>().InitializeAsync(injected.Contains("@molecule/api-resource-comment"));
app.MapGet("/health", () => new { status = "ok" });
app.MapUsers();
app.MapNotifications(injected);
if (injected.Contains("@molecule/api-resource-project")) app.MapProjects();
if (injected.Contains("@molecule/api-resource-task")) app.MapTasks();
if (injected.Contains("@molecule/api-resource-device")) app.MapDevices();
if (injected.Contains("@molecule/api-middleware-request-logging"))
  app.Use(app.Services.GetRequiredService<RequestTelemetry>().CreateRequestLoggingMiddleware().Invoke);
if (injected.Contains("@molecule/api-middleware-analytics"))
  app.Use(app.Services.GetRequiredService<RequestTelemetry>().CreateAnalyticsMiddleware().Invoke);
if (injected.Contains("@molecule/api-resource-comment")) app.MapComments();
app.MapResourceLinks(injected);
if (injected.Contains("@molecule/api-realtime-ws")) app.MapRooms();
if (injected.Contains("@molecule/api-resource-ai-models")) app.MapGet("/api/ai/models", () => Results.Json(AiModelsCatalog.Models));
app.Run();

public partial class Program;
