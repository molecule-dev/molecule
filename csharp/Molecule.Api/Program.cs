using Microsoft.AspNetCore.Identity;
using Molecule.Api;
using Molecule.Core;

var builder = WebApplication.CreateBuilder(args);
var address = builder.Configuration["MOLECULE_LISTEN_ADDR"] ?? "127.0.0.1:4000";
if (builder.Configuration["urls"] is null) builder.WebHost.UseUrls($"http://{address}");
builder.Services.AddMolecule().AddProviders(builder.Configuration).AddDatabase(builder.Configuration);
builder.Services.AddSingleton<IPasswordHasher<Account>, PasswordHasher<Account>>();
builder.Services.AddScoped<Sessions>();
builder.Services.AddSingleton(TimeProvider.System);
var app = builder.Build();
using (var scope = app.Services.CreateScope())
  await scope.ServiceProvider.GetRequiredService<Store>().Database.EnsureCreatedAsync();
app.MapGet("/health", () => new { status = "ok" });
app.MapUsers();
var injected = builder.Configuration.GetSection("injected").Get<string[]>() ?? [];
if (injected.Contains("@molecule/api-resource-comment")) app.MapComments();
if (injected.Contains("@molecule/api-realtime-ws")) app.MapRooms();
app.Run();

public partial class Program;
