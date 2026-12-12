using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Molecule.Core;

namespace Molecule.Api;

public sealed record Credentials(string? Username, string? Email, string? Name, string? Password, System.Text.Json.JsonElement? TwoFactorToken = null, string? DeviceName = null);
public sealed record PasswordChange(string? CurrentPassword, string? NewPassword);
public sealed record ProfileChange(string? Name);

public static partial class Users
{
  private static IResult Error(string code, int status = 400, string maximum = "1024")
  {
    var errorKey = "user.error." + code;
    var error = Locales.Load("@molecule/api-locales-user")["en"].Messages.GetValueOrDefault(errorKey, errorKey)
        .Replace("{{min}}", "8").Replace("{{max}}", maximum);
    if (code == "twoFactorRequiresPassword") return Results.Json(new { errorKey, error, twoFactorRequired = true }, statusCode: status);
    return Results.Json(new { errorKey, error }, statusCode: status);
  }

  private static IResult? CheckPassword(string? password, string missing) => password switch
  {
    null or "" => Error(missing),
    { Length: < 8 } => Error("passwordTooShort"),
    { Length: > 1024 } => Error("passwordTooLong"),
    _ => null
  };

  private static string? Limited(string? input, int limit = 255) => input?.Length > limit ? input[..limit] : input;

  public static void MapUsers(this WebApplication app)
  {
    var users = app.MapGroup("/api/users");
    static async ValueTask<object?> AccountHeaders(EndpointFilterInvocationContext ctx, EndpointFilterDelegate next)
    {
      ctx.HttpContext.Response.Headers.CacheControl = "no-store";
      try { return await next(ctx); }
      catch (PasswordLengthException) { return Error("passwordTooLong", maximum: "72"); }
    }
    users.AddEndpointFilter(AccountHeaders);
    if (app.Services.GetRequiredService<Bonds>().GetAll<IOAuthAuthorization>("oauth").Count > 0)
    {
      users.MapGet("/oauth/{provider}", AuthorizeOAuth).AddEndpointFilter(Throttle);
      users.MapPost("/log-in/oauth", LoginOAuth).AddEndpointFilter(Throttle);
    }
    app.MapPost("/api/users", Signup).AddEndpointFilter(AccountHeaders).AddEndpointFilter(Throttle);
    users.MapPost("/log-in", Login).AddEndpointFilter(Throttle);
    users.MapPost("/forgot-password", ForgotPassword).AddEndpointFilter(Throttle);
    users.MapPost("/reset-password", ResetPassword).AddEndpointFilter(Throttle);
    var secured = users.MapGroup("");
    secured.AddEndpointFilter(async (ctx, next) =>
    {
      var http = ctx.HttpContext;
      var session = await http.RequestServices.GetRequiredService<Sessions>().Resolve(http);
      if (session is null) return Results.Unauthorized();
      if (http.Request.RouteValues["id"] is string id && id != session.User.Id.ToString()) return Results.StatusCode(403);
      http.Items[typeof(Session)] = session;
      return await next(ctx);
    });
    if (app.Services.GetRequiredService<Bonds>().IsBonded("two-factor"))
      secured.MapPost("/{id:guid}/verify-two-factor", VerifyFactor).AddEndpointFilter(Throttle);
    secured.MapGet("/me", Profile);
    secured.MapDelete("/{id:guid}", DeleteAccount);
    secured.MapPatch("/{id:guid}/plan", UpdatePlan);
    secured.MapMethods("/{id:guid}/verify-payment/{provider}", ["GET", "POST"], VerifyPayment);
    users.MapPost("/payment-notification/{provider}", PaymentNotification);
    secured.MapPost("/{id:guid}/billing-portal/{provider}", BillingPortal);
    secured.MapGet("/{id:guid}", Profile);
    secured.MapPatch("/{id:guid}", Update);
    secured.MapPatch("/{id:guid}/password", ChangePassword).AddEndpointFilter(Throttle);
    secured.MapPost("/logout", (HttpContext http, Sessions sessions) => sessions.End(http, Current(http)));
  }

  private static Session Current(HttpContext http) => (Session)http.Items[typeof(Session)]!;
  private static IResult Profile(HttpContext http)
  {
    var user = Current(http).User.Profile();
    return Results.Ok(new { props = user, user });
  }

  private static async Task<IResult> Signup(Credentials input, Store store, Passwords hasher, Sessions sessions, HttpContext http)
  {
    var username = Limited(input.Username?.Trim());
    if (!string.IsNullOrEmpty(username) && !Regex.IsMatch(username, @"^[A-Za-z0-9][A-Za-z0-9_.-]*$")) return Error("usernameInvalid");
    if (CheckPassword(input.Password, "passwordRequired") is IResult error) return error;
    var email = Limited(input.Email?.Trim().ToLowerInvariant(), 1023);
    if (string.IsNullOrEmpty(email)) email = null;
    if (email != null && !Regex.IsMatch(email, @"^[^\s@]+@[^\s@]+\.[^\s@]+$")) return Error("emailInvalid");
    if (string.IsNullOrEmpty(username) && email is null) return Error("identityRequired");
    if (username != null && await store.Accounts.AnyAsync(a => a.Username == username)) return Error("usernameUnavailable", 403);
    if (email != null && await store.Accounts.AnyAsync(a => a.Email == email)) return Error("emailAlreadyRegistered", 403);
    var user = new Account { Username = username, Email = email, Name = Limited(input.Name) };
    user.PasswordHash = await hasher.HashAsync(input.Password!);
    store.Accounts.Add(user);
    try { return await sessions.Start(http, user, 201, deviceName: input.DeviceName); }
    catch (DbUpdateException) when (username != null || email != null)
    {
      if (username != null && await store.Accounts.AnyAsync(a => a.Username == username)) return Error("usernameUnavailable", 403);
      if (email != null && await store.Accounts.AnyAsync(a => a.Email == email)) return Error("emailAlreadyRegistered", 403);
      throw;
    }
  }

  private static async Task<bool> RejectPasswordless(Passwords hasher)
  {
    await hasher.HashAsync("timing-placeholder");
    return false;
  }
  private static Task<bool> Verify(Passwords hasher, Account account, string password)
  {
    // Existing Identity accounts can move to the configured bond on password change.
    if (account.PasswordHash == "") return RejectPasswordless(hasher);
    if (!account.PasswordHash.StartsWith('$'))
      return Task.FromResult(new PasswordHasher<Account>().VerifyHashedPassword(account, account.PasswordHash, password) != PasswordVerificationResult.Failed);
    return hasher.CompareAsync(password, account.PasswordHash);
  }

  private static async Task<IResult> Login(Credentials input, Store store, Passwords hasher, Sessions sessions, HttpContext http)
  {
    var email = input.Email?.Trim().ToLowerInvariant();
    var user = !string.IsNullOrEmpty(input.Username)
        ? await store.Accounts.SingleOrDefaultAsync(a => a.Username == input.Username)
        : string.IsNullOrEmpty(email) ? null : await store.Accounts.SingleOrDefaultAsync(a => a.Email == email);
    if (user == null)
    {
      await hasher.HashAsync("timing-placeholder");
      return Error("invalidCredentials", 403);
    }
    if (!await Verify(hasher, user, input.Password ?? ""))
      return Error("invalidCredentials", 403);
    if (user.TwoFactorEnabled == true && await CheckSecondFactor(http, store, user.Id, input.TwoFactorToken) is IResult challenge) return challenge;
    return await sessions.Start(http, user, 200, deviceName: input.DeviceName);
  }

  private static async Task<IResult> Update(ProfileChange input, Store store, HttpContext http)
  {
    var account = Current(http).User;
    if (input.Name != null) account.Name = Limited(input.Name);
    account.UpdatedAt = DateTime.UtcNow;
    await store.SaveChangesAsync();
    return Profile(http);
  }

  private static async Task<IResult> ChangePassword(PasswordChange input, Store store, Passwords hasher, HttpContext http)
  {
    var current = Current(http);
    var account = current.User;
    if (CheckPassword(input.NewPassword, "newPasswordRequired") is IResult error) return error;
    if (string.IsNullOrEmpty(input.CurrentPassword)) return Error("currentPasswordRequired");
    if (!await Verify(hasher, account, input.CurrentPassword))
      return Error("currentPasswordIncorrect", 403);
    account.PasswordHash = await hasher.HashAsync(input.NewPassword!);
    store.Sessions.RemoveRange(await store.Sessions.Where(s => s.User.Id == account.Id && s.Id != current.Id).ToListAsync());
    await store.SaveChangesAsync();
    return Results.Ok(new { success = true });
  }
}
