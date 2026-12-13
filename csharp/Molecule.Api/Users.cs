using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Molecule.Core;

namespace Molecule.Api;

public sealed record Credentials(string? Username, string? Email, string? Name, string? Password, JsonElement? TwoFactorToken = null, string? DeviceName = null);
public sealed record PasswordChange(string? CurrentPassword, string? NewPassword);
public sealed record ProfileChange(string? Name);
public sealed record PublicProfile(Guid Id, string? Username, string? Name, string? Bio, string? Avatar);

public interface IDefaultPlanService
{
  PaymentPlan? GetDefaultPlan();
}

public interface IDeletablePaymentRecords
{
  Task DeleteByUserId(Guid userId);
}

public sealed record ProvisionUserProps(
  string? Username = null,
  string? Name = null,
  string? Email = null,
  bool? EmailVerified = null,
  string? Avatar = null,
  string? Bio = null,
  string? PlanKey = null,
  string? PlanExpiresAt = null,
  bool? PlanAutoRenews = null,
  bool? TwoFactorEnabled = null);

public sealed record ProvisionUserInput(ProvisionUserProps Props, string? Password = null, string? CompleteId = null);
public sealed record ProvisionRecovery(Guid Id, bool PasswordRequired);

public sealed record ProvisionUserResult(
  string Status,
  Guid? Id = null,
  JsonObject? Props = null,
  bool? HasPassword = null,
  string? Reason = null,
  string? ErrorKey = null,
  string? Error = null,
  ProvisionRecovery? Recovery = null);

public sealed record CreateAccountInput(string Password, string? Username = null, string? Email = null, string? Name = null, string? DeviceName = null);
public sealed record SignInInput(string Password, string? Username = null, string? Email = null, string? TwoFactorToken = null, string? DeviceName = null);

public sealed record AccountResult(
  bool Ok,
  JsonObject? User = null,
  string? Token = null,
  string? Reason = null,
  string? Field = null,
  string? Message = null,
  int StatusCode = 200,
  string? ErrorKey = null);

public static partial class Users
{
  private const int MaxAvatarLength = 256 * 1024;
  private const int MaxBioLength = 1000;
  private const int MinPasswordLength = 8;
  private const int MaxPasswordLength = 1024;
  private const int MaxUsernameLength = 255;
  private const int MaxEmailLength = 1023;

  private static readonly Regex UsernamePattern = new(@"^[A-Za-z0-9][A-Za-z0-9_.-]*$", RegexOptions.Compiled);
  private static readonly Regex EmailPattern = new(@"^[^\s@]+@[^\s@]+\.[^\s@]+$", RegexOptions.Compiled);
  private static readonly JsonElement EmptyObject = JsonSerializer.SerializeToElement(new { });
  private static readonly IReadOnlyDictionary<string, string> UserLocaleDefaults =
    Locales.Load("@molecule/api-locales-user")["en"].Messages;

  private static readonly Dictionary<string, string> FallbackMessages = new()
  {
    ["resource.error.unauthorized"] = "Unauthorized.",
    ["resource.error.forbidden"] = "Forbidden.",
    ["user.error.badRequest"] = "Bad request.",
    ["user.error.notFound"] = "Not found.",
    ["user.error.passwordRequired"] = "Password is required.",
    ["user.error.passwordTooShort"] = "Password must be at least {{min}} characters",
    ["user.error.passwordTooLong"] = "Password must be at most {{max}} characters",
    ["user.error.usernameInvalid"] = "Username may use only letters, numbers, dots, hyphens and underscores.",
    ["user.error.usernameCannotBeEmpty"] = "Username cannot be empty.",
    ["user.error.usernameUnavailable"] = "Username is unavailable.",
    ["user.error.emailInvalid"] = "Email is invalid.",
    ["user.error.emailAlreadyRegistered"] = "Email is already registered.",
    ["user.error.emailRequired"] = "Email is required.",
    ["user.error.bodyNestedUnderUser"] = "This body nests its fields under \"user\"; send username, email and password at the top level.",
    ["user.error.credentialsNested"] = "This login endpoint reads credentials at the top level, but this body nests them under {{envelope}}. Set loginEndpoint to the route that unwraps this envelope, or use createRequestHandler with mapRequest to unwrap req.body[{{envelope}}] before handlers.logIn.",
    ["user.error.invalidCredentials"] = "Invalid credentials.",
    ["user.error.invalidTwoFactorToken"] = "Invalid two-factor token.",
    ["user.error.twoFactorVerificationUnavailable"] = "Two-factor verification unavailable.",
    ["user.error.twoFactorRequiresPassword"] = "Two-factor authentication is enabled on this account. Sign in with your email and password to continue.",
    ["user.error.twoFactorRequired"] = "A two-factor code is required.",
    ["user.error.loginFailed"] = "Login failed.",
    ["user.error.failedToCreateSession"] = "Failed to create session.",
    ["user.error.failedToHashPassword"] = "Failed to hash password.",
    ["user.error.failedToCreateUser"] = "Failed to create user.",
    ["user.error.failedToReadUser"] = "Failed to read user.",
    ["user.error.failedToUpdateUser"] = "Failed to update user.",
    ["user.error.failedToDeleteUser"] = "Failed to delete user.",
    ["user.error.failedToUpdatePassword"] = "Failed to update password.",
    ["user.error.failedToProcessPasswordReset"] = "Failed to process password reset.",
    ["user.error.passwordResetUnavailable"] = "Password reset is not available.",
    ["user.error.newPasswordRequired"] = "New password is required.",
    ["user.error.currentPasswordRequired"] = "Current password is required.",
    ["user.error.currentPasswordIncorrect"] = "Current password is incorrect.",
    ["user.error.tokenRequired"] = "Token is required.",
    ["user.error.invalidToken"] = "Invalid token.",
    ["user.error.avatarTooLarge"] = "Avatar must be {{max}} characters or fewer.",
    ["user.error.bioTooLong"] = "Bio must be {{max}} characters or fewer.",
    ["user.error.noUpdatableFields"] = "No updatable fields were provided.",
    ["user.error.oauthDataInvalid"] = "oauthData must be an object.",
    ["user.error.oauthStateMismatch"] = "OAuth state mismatch — possible CSRF attack",
    ["user.error.oauthServerNotConfigured"] = "OAuth server \"{{server}}\" is not configured.",
    ["user.error.oauthVerificationFailed"] = "OAuth verification failed.",
    ["user.error.oauthEmailCollision"] = "An account already exists for this email. Please sign in with your original method, then link this provider from your account settings.",
    ["user.error.oauthLoginFailed"] = "OAuth login failed.",
    ["user.error.tooManyRequests"] = "Too many attempts. Please wait and try again.",
    ["user.error.identityRequired"] = "Provisioning needs a username or an email to identify the account.",
    ["user.error.usernameEmailConflict"] = "The username and the email belong to two different existing accounts.",
    ["user.error.completeTargetMissing"] = "No account exists with the id supplied as completeId.",
    ["user.error.completeIdentityMismatch"] = "The supplied username or email does not identify the completeId account.",
    ["user.error.completeNotOwned"] = "The completeId account signs in through OAuth; its credentials are not provisioned here.",
    ["user.notification.newLogin"] = "New Login",
    ["user.notification.newLoginBody"] = "New login from {{deviceName}}."
  };

  internal static string Translate(Translation? translation, string key, IReadOnlyDictionary<string, string>? values = null, string? defaultValue = null)
  {
    var fallback = defaultValue
      ?? (UserLocaleDefaults.TryGetValue(key, out var loaded) ? loaded : null)
      ?? (FallbackMessages.TryGetValue(key, out var builtin) ? builtin : key);
    if (translation != null) return translation.T(key, values, fallback);
    return values == null ? fallback : SimpleTranslator.Interpolate(fallback, values);
  }

  private static Translation? GetTranslation(HttpContext? http) => http?.RequestServices.GetService<Translation>();

  private static IResult Error(string code, int status = 400, string maximum = "1024")
    => Error(null, code, status, maximum);

  private static IResult Error(HttpContext? http, string code, int status = 400, string maximum = "1024", IReadOnlyDictionary<string, string>? values = null)
  {
    var errorKey = "user.error." + code;
    var vars = new Dictionary<string, string> { ["min"] = MinPasswordLength.ToString(CultureInfo.InvariantCulture), ["max"] = maximum };
    if (values != null)
      foreach (var (k, v) in values) vars[k] = v;
    var error = Translate(GetTranslation(http), errorKey, vars);
    if (code == "twoFactorRequiresPassword") return Results.Json(new { errorKey, error, twoFactorRequired = true }, statusCode: status);
    return Results.Json(new { errorKey, error }, statusCode: status);
  }

  private static IResult ResourceError(HttpContext http, string errorKey, string defaultValue, int status)
  {
    var error = Translate(GetTranslation(http), errorKey, defaultValue: defaultValue);
    return Results.Json(new { error, errorKey }, statusCode: status);
  }

  private static IResult? CheckPassword(HttpContext? http, string? password, string missing) => password switch
  {
    null or "" => Error(http, missing),
    { Length: < MinPasswordLength } => Error(http, "passwordTooShort"),
    { Length: > MaxPasswordLength } => Error(http, "passwordTooLong"),
    _ => null
  };

  private static string? Limited(string? input, int limit = MaxUsernameLength) => input?.Length > limit ? input[..limit] : input;

  private static string Iso(DateTime value) =>
    (value.Kind == DateTimeKind.Unspecified ? DateTime.SpecifyKind(value, DateTimeKind.Utc) : value.ToUniversalTime())
      .ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

  private static string JsString(JsonElement el) => el.ValueKind switch
  {
    JsonValueKind.String => el.GetString()!,
    JsonValueKind.True => "true",
    JsonValueKind.False => "false",
    JsonValueKind.Null => "null",
    JsonValueKind.Number => el.GetRawText(),
    JsonValueKind.Array => string.Join(",", el.EnumerateArray().Select(JsString)),
    JsonValueKind.Object => "[object Object]",
    _ => ""
  };

  private static async Task<(bool Ok, JsonElement Body)> ReadJsonBodyAsync(HttpContext http)
  {
    using var reader = new StreamReader(http.Request.Body);
    var raw = await reader.ReadToEndAsync(http.RequestAborted);
    if (raw.Length == 0) return (true, EmptyObject);
    try
    {
      using var doc = JsonDocument.Parse(raw);
      return (true, doc.RootElement.Clone());
    }
    catch (JsonException) { return (false, default); }
  }

  private static bool IsNestedSignupBody(JsonElement body)
  {
    if (body.ValueKind != JsonValueKind.Object) return false;
    if (!body.TryGetProperty("user", out var user) || user.ValueKind != JsonValueKind.Object) return false;
    return user.TryGetProperty("password", out _);
  }

  private static string? NestedCredentialsEnvelope(JsonElement body)
  {
    if (body.ValueKind != JsonValueKind.Object) return null;
    if (body.TryGetProperty("username", out _) || body.TryGetProperty("email", out _) || body.TryGetProperty("password", out _) || body.TryGetProperty("passwordResetToken", out _))
      return null;
    foreach (var prop in body.EnumerateObject())
    {
      if (prop.Value.ValueKind != JsonValueKind.Object) continue;
      bool HasString(string key) => prop.Value.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String;
      if ((HasString("username") || HasString("email")) && (HasString("password") || HasString("passwordResetToken")))
        return prop.Name;
    }
    return null;
  }

  private static JsonObject? BuildPlanInfo(Bonds bonds, TimeProvider clock, Account account)
  {
    if (bonds.Get<IPlanService>("plans") is not { } plans) return null;
    var key = account.Plan?.PlanKey ?? "";
    var plan = plans.FindPlan(key);
    if (plan != null)
    {
      var expiresAt = account.Plan?.PlanExpiresAt;
      var isExpired = !string.IsNullOrEmpty(expiresAt)
        && DateTimeOffset.TryParse(expiresAt, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var parsed)
        && parsed < clock.GetUtcNow();
      var info = new JsonObject { ["planKey"] = plan.PlanKey };
      if (plan.PlatformKey != null) info["platformKey"] = plan.PlatformKey;
      if (plan.PlatformProductId != null) info["platformProductId"] = plan.PlatformProductId;
      info["isExpired"] = isExpired;
      if (expiresAt != null) info["expiresAt"] = expiresAt;
      if (account.Plan?.PlanAutoRenews is { } renews) info["autoRenews"] = renews;
      return info;
    }
    PaymentPlan? fallback = null;
    if (plans is IDefaultPlanService defaultService) fallback = defaultService.GetDefaultPlan();
    else if (plans.GetType().GetMethod("GetDefaultPlan", Type.EmptyTypes)?.Invoke(plans, null) is PaymentPlan reflected) fallback = reflected;
    else fallback = plans.FindPlan("");
    if (fallback == null) return null;
    var def = new JsonObject { ["planKey"] = fallback.PlanKey };
    if (fallback.PlatformKey != null) def["platformKey"] = fallback.PlatformKey;
    if (fallback.PlatformProductId != null) def["platformProductId"] = fallback.PlatformProductId;
    return def;
  }

  public static void MapUsers(this WebApplication app)
  {
    var users = app.MapGroup("/api/users");
    static async ValueTask<object?> AccountHeaders(EndpointFilterInvocationContext ctx, EndpointFilterDelegate next)
    {
      ctx.HttpContext.Response.Headers.CacheControl = "no-store";
      try { return await next(ctx); }
      catch (PasswordLengthException) { return Error(ctx.HttpContext, "passwordTooLong", maximum: "72"); }
      catch (BadHttpRequestException) { return Error(ctx.HttpContext, "badRequest", 400); }
    }
    users.AddEndpointFilter(AccountHeaders);
    if (app.Services.GetRequiredService<Bonds>().GetAll<IOAuthAuthorization>("oauth").Count > 0)
    {
      users.MapGet("/oauth/{provider}", AuthorizeOAuth).AddEndpointFilter(Throttle);
      users.MapPost("/log-in/oauth", LoginOAuth);
    }
    app.MapPost("/api/users", Signup).AddEndpointFilter(AccountHeaders);
    users.MapPost("/log-in", Login);
    users.MapPost("/forgot-password", ForgotPassword);
    users.MapPost("/reset-password", ResetPassword);
    var secured = users.MapGroup("");
    secured.AddEndpointFilter(async (ctx, next) =>
    {
      var http = ctx.HttpContext;
      var session = await http.RequestServices.GetRequiredService<Sessions>().Resolve(http);
      if (session is null) return ResourceError(http, "resource.error.unauthorized", "Unauthorized.", 401);
      if (http.Request.RouteValues["id"] is string id)
      {
        if (id == "me")
          http.Request.RouteValues["id"] = session.User.Id.ToString();
        else if (id != session.User.Id.ToString())
          return ResourceError(http, "resource.error.forbidden", "Forbidden.", 403);
      }
      http.Items[typeof(Session)] = session;
      return await next(ctx);
    });
    if (app.Services.GetRequiredService<Bonds>().IsBonded("two-factor"))
      secured.MapPost("/{id}/verify-two-factor", VerifyFactor).AddEndpointFilter(Throttle);
    secured.MapGet("/me", ReadSelf);
    secured.MapDelete("/{id}", DeleteAccount);
    secured.MapPatch("/{id}/plan", UpdatePlan);
    secured.MapMethods("/{id}/verify-payment/{provider}", ["GET", "POST"], VerifyPayment);
    users.MapPost("/payment-notification/{provider}", PaymentNotification);
    secured.MapPost("/{id}/billing-portal/{provider}", BillingPortal);
    secured.MapGet("/{id}", ReadUser);
    secured.MapPatch("/{id}", Update);
    secured.MapPatch("/{id}/password", ChangePassword);
    secured.MapPost("/logout", (HttpContext http, Sessions sessions) => sessions.End(http, Current(http)));
  }

  private static Session Current(HttpContext http) => (Session)http.Items[typeof(Session)]!;

  private static async Task<IResult> ReadSelf(HttpContext http, Store store, Bonds bonds, TimeProvider clock)
  {
    var session = Current(http);
    var account = await store.Accounts.AsNoTracking().SingleOrDefaultAsync(a => a.Id == session.User.Id);
    if (account == null) return ResourceError(http, "resource.error.unauthorized", "Unauthorized.", 401);
    var props = account.Profile();
    var body = new JsonObject
    {
      ["props"] = props,
      ["user"] = props.DeepClone()
    };
    if (BuildPlanInfo(bonds, clock, account) is { } plan) body["plan"] = plan;
    if (http.Items.TryGetValue(Sessions.AuthTokenKey, out var rawToken) && rawToken is string accessToken && accessToken.Length > 0)
      body["accessToken"] = accessToken;
    var factor = await store.Factors.AsNoTracking().SingleOrDefaultAsync(f => f.AccountId == account.Id);
    body["twoFactorEnabled"] = account.TwoFactorEnabled == true;
    body["hasPendingTwoFactor"] = factor?.Pending != null;
    return Results.Json(body, statusCode: 200);
  }

  private static async Task<IResult> ReadUser(HttpContext http, Store store, Bonds bonds, TimeProvider clock)
  {
    var session = Current(http);
    if (http.Request.RouteValues["id"]?.ToString() is not { } rawId || !Guid.TryParse(rawId, out var id))
      return Error(http, "notFound", 404);
    var account = await store.Accounts.AsNoTracking().SingleOrDefaultAsync(a => a.Id == id);
    if (account == null) return Error(http, "notFound", 404);
    var body = new JsonObject { ["props"] = account.Profile() };
    if (BuildPlanInfo(bonds, clock, account) is { } plan) body["plan"] = plan;
    if (session.User.Id == id)
    {
      var factor = await store.Factors.AsNoTracking().SingleOrDefaultAsync(f => f.AccountId == account.Id);
      body["twoFactorEnabled"] = account.TwoFactorEnabled == true;
      body["hasPendingTwoFactor"] = factor?.Pending != null;
    }
    return Results.Json(body, statusCode: 200);
  }

  internal sealed record SignupOutcome(int StatusCode, JsonObject? Props = null, string? AccessToken = null, string? ErrorKey = null, string? ErrorMessage = null);

  internal static async Task<SignupOutcome> SignupCore(
    JsonElement body,
    HttpContext http,
    Store store,
    Passwords hasher,
    Sessions sessions,
    Bonds bonds,
    Translation? translation = null)
  {
    var t = translation ?? GetTranslation(http);
    SignupOutcome Fail(string code, int status = 400, string maximum = "1024")
    {
      var key = "user.error." + code;
      var msg = Translate(t, key, new Dictionary<string, string> { ["min"] = MinPasswordLength.ToString(CultureInfo.InvariantCulture), ["max"] = maximum });
      return new(status, ErrorKey: key, ErrorMessage: msg);
    }

    if (body.ValueKind == JsonValueKind.Null) return Fail("badRequest");
    string? username = null;
    string? name = null;
    string? email = null;
    string? password = null;
    string? deviceName = null;

    if (body.ValueKind == JsonValueKind.Object)
    {
      if (body.TryGetProperty("username", out var usernameEl))
      {
        username = Limited(JsString(usernameEl).Trim(), MaxUsernameLength);
        if (!string.IsNullOrEmpty(username) && !UsernamePattern.IsMatch(username))
          return Fail("usernameInvalid");
      }
      if (body.TryGetProperty("name", out var nameEl))
        name = Limited(JsString(nameEl), MaxUsernameLength);
      if (body.TryGetProperty("password", out var passwordEl) && passwordEl.ValueKind == JsonValueKind.String)
        password = passwordEl.GetString();
      if (body.TryGetProperty("deviceName", out var deviceEl) && deviceEl.ValueKind == JsonValueKind.String)
        deviceName = deviceEl.GetString();
      if (string.IsNullOrEmpty(password) && IsNestedSignupBody(body))
        return Fail("bodyNestedUnderUser");
    }

    if (string.IsNullOrEmpty(password)) return Fail("passwordRequired");
    if (password.Length > MaxPasswordLength) return Fail("passwordTooLong");
    if (password.Length < MinPasswordLength) return Fail("passwordTooShort");

    if (body.ValueKind == JsonValueKind.Object && body.TryGetProperty("email", out var emailEl))
    {
      if (emailEl.ValueKind == JsonValueKind.Null || (emailEl.ValueKind == JsonValueKind.String && emailEl.GetString() == ""))
      {
        email = null;
      }
      else
      {
        var normalized = Limited(JsString(emailEl).Trim().ToLowerInvariant(), MaxEmailLength);
        email = string.IsNullOrEmpty(normalized) ? null : normalized;
        if (email != null && !EmailPattern.IsMatch(email)) return Fail("emailInvalid");
      }
    }

    if (username != null && await store.Accounts.AnyAsync(a => a.Username == username)) return Fail("usernameUnavailable", 403);
    if (email != null && await store.Accounts.AnyAsync(a => a.Email == email)) return Fail("emailAlreadyRegistered", 403);

    string passwordHash;
    try
    {
      passwordHash = await hasher.HashAsync(password);
    }
    catch (PasswordLengthException)
    {
      return Fail("passwordTooLong", 400, "72");
    }

    var user = new Account { Username = username, Email = email, Name = name, PasswordHash = passwordHash };
    store.Accounts.Add(user);
    string accessToken;
    try
    {
      (accessToken, _) = await sessions.Issue(http, user, deviceName);
    }
    catch (DbUpdateException) when (username != null || email != null)
    {
      store.Entry(user).State = EntityState.Detached;
      if (username != null && await store.Accounts.AnyAsync(a => a.Username == username)) return Fail("usernameUnavailable", 403);
      if (email != null && await store.Accounts.AnyAsync(a => a.Email == email)) return Fail("emailAlreadyRegistered", 403);
      throw;
    }

    await Track(bonds, "user.signup", user.Id, new Dictionary<string, object> { ["method"] = "password" });
    await Identify(bonds, user.Id, user.Email, user.Name);
    return new(201, Props: user.Profile(), AccessToken: accessToken);
  }

  private static async Task<IResult> Signup(HttpContext http, Store store, Passwords hasher, Sessions sessions, Bonds bonds, RateLimits limits)
  {
    var (ok, body) = await ReadJsonBodyAsync(http);
    if (!ok) return Error(http, "badRequest");
    if (await LimitAuth(http, limits, Field(body, "username"), Field(body, "email")) is { } limited) return limited;
    var outcome = await SignupCore(body, http, store, hasher, sessions, bonds);
    if (outcome.Props == null)
      return Results.Json(new { errorKey = outcome.ErrorKey, error = outcome.ErrorMessage }, statusCode: outcome.StatusCode);
    var response = new JsonObject
    {
      ["props"] = outcome.Props,
      ["user"] = outcome.Props.DeepClone(),
      ["accessToken"] = outcome.AccessToken
    };
    return Results.Json(response, statusCode: 201);
  }

  internal static async Task<bool> RejectPasswordless(Passwords hasher)
  {
    await hasher.HashAsync("timing-placeholder");
    return false;
  }

  internal static Task<bool> Verify(Passwords hasher, Account account, string password)
  {
    // Existing Identity accounts can move to the configured bond on password change.
    if (account.PasswordHash == "") return RejectPasswordless(hasher);
    if (!account.PasswordHash.StartsWith('$'))
      return Task.FromResult(new PasswordHasher<Account>().VerifyHashedPassword(account, account.PasswordHash, password) != PasswordVerificationResult.Failed);
    return hasher.CompareAsync(password, account.PasswordHash);
  }

  private static async Task NotifyLoginAsync(
    Bonds bonds,
    PushNotifications? push,
    Translation? translation,
    Guid userId,
    Guid currentDeviceId,
    string deviceName)
  {
    try
    {
      if (push == null) return;
      if (!push.HasProvider() && !push.HasNativeProvider("fcm") && !push.HasNativeProvider("apn")) return;
      var deviceService = bonds.Get<IDeviceService>("device");
      if (deviceService == null) return;
      var targets = await deviceService.GetWithPushSubscription(userId);
      if (targets.Length == 0) return;
      var title = Translate(translation, "user.notification.newLogin");
      var bodyText = Translate(translation, "user.notification.newLoginBody", new Dictionary<string, string> { ["deviceName"] = deviceName });
      var payload = JsonSerializer.SerializeToElement(new
      {
        title,
        options = new
        {
          body = bodyText,
          data = new
          {
            titleKey = "user.notification.newLogin",
            bodyKey = "user.notification.newLoginBody"
          }
        }
      }, JsonSerializerOptions.Web);
      foreach (var target in targets)
      {
        if (target.Id == currentDeviceId || target.PushSubscription == null) continue;
        try
        {
          var targetJson = new JsonObject { ["pushSubscription"] = target.PushSubscription.DeepClone() };
          if (!string.IsNullOrEmpty(target.PushPlatform)) targetJson["pushPlatform"] = target.PushPlatform;
          await push.SendToDevice(JsonSerializer.SerializeToElement(targetJson), payload);
        }
        catch (Exception) { /* Per-device push failure never breaks login. */ }
      }
    }
    catch (Exception) { /* Best-effort notification. */ }
  }

  internal sealed record LoginOutcome(
    int StatusCode,
    JsonObject? Props = null,
    string? AccessToken = null,
    bool TwoFactorRequired = false,
    string? ErrorKey = null,
    string? ErrorMessage = null,
    IResult? RawChallenge = null);

  internal static async Task<LoginOutcome> LoginCore(
    JsonElement body,
    HttpContext http,
    Store store,
    Passwords hasher,
    Sessions sessions,
    Bonds bonds,
    TimeProvider clock,
    PushNotifications? push = null,
    Translation? translation = null,
    bool allowResetToken = true)
  {
    var t = translation ?? GetTranslation(http);
    LoginOutcome Fail(string code, int status = 403, IReadOnlyDictionary<string, string>? values = null)
    {
      var key = "user.error." + code;
      var msg = Translate(t, key, values);
      return new(status, ErrorKey: key, ErrorMessage: msg);
    }

    if (NestedCredentialsEnvelope(body) is { } envelope)
      return Fail("credentialsNested", 400, new Dictionary<string, string> { ["envelope"] = JsonSerializer.Serialize(envelope) });

    var username = Field(body, "username") ?? "";
    var rawEmail = Field(body, "email") ?? "";
    var password = Field(body, "password") ?? "";
    var passwordResetToken = allowResetToken ? Field(body, "passwordResetToken") ?? "" : "";
    JsonElement? twoFactorToken = body.ValueKind == JsonValueKind.Object && body.TryGetProperty("twoFactorToken", out var tfEl) ? tfEl : null;
    var rawDeviceName = Field(body, "deviceName");
    var effectiveDeviceName = string.IsNullOrEmpty(rawDeviceName) ? "Unknown" : rawDeviceName;

    Account? user = null;
    if (username.Length > 0)
    {
      user = await store.Accounts.SingleOrDefaultAsync(a => a.Username == username);
    }
    else if (rawEmail.Length > 0)
    {
      var normalizedEmail = rawEmail.Trim().ToLowerInvariant();
      if (normalizedEmail.Length > 0)
        user = await store.Accounts.SingleOrDefaultAsync(a => a.Email == normalizedEmail);
    }

    if (user == null)
    {
      if (password.Length > 0) await hasher.HashAsync("timing-placeholder");
      await Track(bonds, "user.login_failed", null, new Dictionary<string, object> { ["reason"] = "invalid_credentials" });
      return Fail("invalidCredentials", 403);
    }

    var authenticated = false;
    var ranPasswordCompare = false;
    var authenticatedByResetToken = false;
    string? verifiedResetDigest = null;

    if (password.Length > 0 && !string.IsNullOrEmpty(user.PasswordHash))
    {
      ranPasswordCompare = true;
      authenticated = await Verify(hasher, user, password);
    }

    if (!authenticated && passwordResetToken.Length > 0)
    {
      var candidateDigest = Digest(passwordResetToken);
      var recovery = await store.Recoveries.AsNoTracking().SingleOrDefaultAsync(r => r.AccountId == user.Id);
      if (recovery != null
        && System.Security.Cryptography.CryptographicOperations.FixedTimeEquals(
          System.Text.Encoding.UTF8.GetBytes(candidateDigest),
          System.Text.Encoding.UTF8.GetBytes(recovery.Digest)))
      {
        var age = clock.GetUtcNow().UtcDateTime - recovery.Issued;
        if (age >= TimeSpan.Zero && age <= TimeSpan.FromHours(1))
        {
          authenticated = true;
          authenticatedByResetToken = true;
          verifiedResetDigest = candidateDigest;
        }
      }
    }

    if (!authenticated)
    {
      if (password.Length > 0 && !ranPasswordCompare) await RejectPasswordless(hasher);
      await Track(bonds, "user.login_failed", null, new Dictionary<string, object> { ["reason"] = "invalid_credentials" });
      return Fail("invalidCredentials", 403);
    }

    if (user.TwoFactorEnabled == true && await CheckSecondFactor(http, store, user.Id, twoFactorToken) is { } challenge)
    {
      if (challenge is IStatusCodeHttpResult { StatusCode: 206 })
      {
        await Track(bonds, "user.two_factor_required", user.Id);
        return new(206, TwoFactorRequired: true, RawChallenge: challenge);
      }
      var status = (challenge as IStatusCodeHttpResult)?.StatusCode ?? 500;
      return new(status, RawChallenge: challenge, ErrorKey: status == 403 ? "user.error.invalidTwoFactorToken" : "user.error.twoFactorVerificationUnavailable", ErrorMessage: Translate(t, status == 403 ? "user.error.invalidTwoFactorToken" : "user.error.twoFactorVerificationUnavailable"));
    }

    // Consume one-time reset token ATOMICALLY only after all challenges (including 2FA) pass.
    if (authenticatedByResetToken && verifiedResetDigest != null)
    {
      if (await store.Recoveries.Where(r => r.AccountId == user.Id && r.Digest == verifiedResetDigest).ExecuteDeleteAsync() != 1)
      {
        await Track(bonds, "user.login_failed", null, new Dictionary<string, object> { ["reason"] = "invalid_credentials" });
        return Fail("invalidCredentials", 403);
      }
    }

    var (accessToken, deviceId) = await sessions.Issue(http, user, rawDeviceName);
    await NotifyLoginAsync(bonds, push ?? http.RequestServices.GetService<PushNotifications>(), t, user.Id, deviceId, effectiveDeviceName);
    await Track(bonds, "user.login", user.Id, new Dictionary<string, object> { ["method"] = authenticatedByResetToken ? "reset_token" : "password" });
    return new(200, Props: user.Profile(), AccessToken: accessToken);
  }

  private static async Task<IResult> Login(HttpContext http, Store store, Passwords hasher, Sessions sessions, Bonds bonds, RateLimits limits, TimeProvider clock)
  {
    var (ok, body) = await ReadJsonBodyAsync(http);
    if (!ok) return Error(http, "badRequest");
    if (await LimitAuth(http, limits, Field(body, "username"), Field(body, "email")) is { } limited) return limited;
    var outcome = await LoginCore(body, http, store, hasher, sessions, bonds, clock);
    if (outcome.RawChallenge != null) return outcome.RawChallenge;
    if (outcome.Props == null)
      return Results.Json(new { errorKey = outcome.ErrorKey, error = outcome.ErrorMessage }, statusCode: outcome.StatusCode);
    var response = new JsonObject
    {
      ["props"] = outcome.Props,
      ["user"] = outcome.Props.DeepClone(),
      ["accessToken"] = outcome.AccessToken
    };
    return Results.Json(response, statusCode: 200);
  }

  private static async Task<IResult> Update(HttpContext http, Store store, Passwords hasher, Bonds bonds, RateLimits limits)
  {
    var (ok, body) = await ReadJsonBodyAsync(http);
    if (!ok) return Error(http, "badRequest");
    var account = Current(http).User;
    if (body.ValueKind == JsonValueKind.Null || body.ValueKind is JsonValueKind.String or JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False)
      return Error(http, "badRequest");
    if (body.ValueKind != JsonValueKind.Object)
      return Error(http, "noUpdatableFields");

    // Share the credential-change rate limit when the body attempts to set or clear email.
    if (body.TryGetProperty("email", out _))
    {
      if (await LimitAuth(http, limits, null, null, account.Id.ToString()) is { } limited) return limited;
    }

    var updatedProps = new JsonObject();
    var updatedFields = new List<string>();
    var tracked = await store.Accounts.SingleOrDefaultAsync(a => a.Id == account.Id);
    if (tracked == null) return Error(http, "notFound", 404);

    if (body.TryGetProperty("username", out var usernameEl))
    {
      var username = Limited(JsString(usernameEl).Trim(), MaxUsernameLength)!;
      if (username.Length == 0) return Error(http, "usernameCannotBeEmpty");
      if (!UsernamePattern.IsMatch(username)) return Error(http, "usernameInvalid");
      if (await store.Accounts.AnyAsync(a => a.Username == username && a.Id != tracked.Id))
        return Error(http, "usernameUnavailable", 403);
      tracked.Username = username;
      updatedProps["username"] = username;
      updatedFields.Add("username");
    }

    if (body.TryGetProperty("name", out var nameEl))
    {
      var name = Limited(JsString(nameEl), MaxUsernameLength)!;
      tracked.Name = name;
      updatedProps["name"] = name;
      updatedFields.Add("name");
    }

    if (body.TryGetProperty("email", out var emailEl))
    {
      string? nextEmail;
      if (emailEl.ValueKind == JsonValueKind.Null || (emailEl.ValueKind == JsonValueKind.String && emailEl.GetString() == ""))
      {
        nextEmail = null;
      }
      else
      {
        nextEmail = Limited(JsString(emailEl).Trim().ToLowerInvariant(), MaxEmailLength) ?? "";
        if (!EmailPattern.IsMatch(nextEmail)) return Error(http, "emailInvalid");
        if (await store.Accounts.AnyAsync(a => a.Email == nextEmail && a.Id != tracked.Id))
          return Error(http, "emailAlreadyRegistered", 403);
      }

      var changingEmail = tracked.Email != nextEmail;
      if (changingEmail)
      {
        if (!string.IsNullOrEmpty(tracked.PasswordHash))
        {
          var currentPassword = Field(body, "currentPassword") ?? "";
          if (currentPassword.Length == 0) return Error(http, "currentPasswordRequired");
          if (!await Verify(hasher, tracked, currentPassword)) return Error(http, "currentPasswordIncorrect", 403);
        }
        tracked.EmailVerified = false;
        if (tracked.Identity != null) tracked.Identity.EmailVerified = false;
        updatedProps["emailVerified"] = false;
        updatedFields.Add("emailVerified");
      }

      tracked.Email = nextEmail;
      updatedProps["email"] = nextEmail;
      updatedFields.Add("email");
    }

    if (body.TryGetProperty("avatar", out var avatarEl))
    {
      if (avatarEl.ValueKind == JsonValueKind.Null || (avatarEl.ValueKind == JsonValueKind.String && avatarEl.GetString() == ""))
      {
        tracked.Avatar = null;
        updatedProps["avatar"] = null;
        updatedFields.Add("avatar");
      }
      else
      {
        var avatar = JsString(avatarEl);
        if (avatar.Length > MaxAvatarLength)
          return Error(http, "avatarTooLarge", maximum: MaxAvatarLength.ToString(CultureInfo.InvariantCulture));
        tracked.Avatar = avatar;
        updatedProps["avatar"] = avatar;
        updatedFields.Add("avatar");
      }
    }

    if (body.TryGetProperty("bio", out var bioEl))
    {
      if (bioEl.ValueKind == JsonValueKind.Null)
      {
        tracked.Bio = null;
        if (tracked.Identity != null) tracked.Identity.Bio = null;
        updatedProps["bio"] = null;
        updatedFields.Add("bio");
      }
      else
      {
        var bio = JsString(bioEl);
        if (bio.Length > MaxBioLength)
          return Error(http, "bioTooLong", maximum: MaxBioLength.ToString(CultureInfo.InvariantCulture));
        tracked.Bio = bio;
        if (tracked.Identity != null) tracked.Identity.Bio = bio;
        updatedProps["bio"] = bio;
        updatedFields.Add("bio");
      }
    }

    if (body.TryGetProperty("oauthData", out var oauthDataEl))
    {
      if (oauthDataEl.ValueKind == JsonValueKind.Array)
      {
        return Results.Json(new
        {
          error = "Error: User.oauthData: Invalid input: expected record, received array",
          errorKey = "resource.error.unknownError"
        }, statusCode: 400);
      }
      if (oauthDataEl.ValueKind != JsonValueKind.Object) return Error(http, "oauthDataInvalid");
      tracked.OAuthData = oauthDataEl.GetRawText();
      updatedProps["oauthData"] = JsonNode.Parse(tracked.OAuthData);
      updatedFields.Add("oauthData");
    }

    if (updatedFields.Count == 0) return Error(http, "noUpdatableFields");

    tracked.UpdatedAt = DateTime.UtcNow;
    updatedProps["updatedAt"] = Iso(tracked.UpdatedAt);
    try
    {
      await store.SaveChangesAsync();
    }
    catch (DbUpdateException)
    {
      if (tracked.Username != null && await store.Accounts.AsNoTracking().AnyAsync(a => a.Username == tracked.Username && a.Id != tracked.Id))
        return Error(http, "usernameUnavailable", 403);
      if (tracked.Email != null && await store.Accounts.AsNoTracking().AnyAsync(a => a.Email == tracked.Email && a.Id != tracked.Id))
        return Error(http, "emailAlreadyRegistered", 403);
      return Error(http, "failedToUpdateUser", 500);
    }

    await Track(bonds, "user.profile_updated", tracked.Id, new Dictionary<string, object> { ["fields"] = updatedFields.ToArray() });
    return Results.Json(new JsonObject { ["props"] = updatedProps }, statusCode: 200);
  }

  private static async Task<IResult> ChangePassword(HttpContext http, Store store, Passwords hasher, Bonds bonds, RateLimits limits)
  {
    var current = Current(http);
    var account = current.User;
    if (await LimitAuth(http, limits, null, null, account.Id.ToString()) is { } limited) return limited;
    var (ok, body) = await ReadJsonBodyAsync(http);
    if (!ok) return Error(http, "badRequest");

    var currentPassword = Field(body, "currentPassword");
    var newPassword = Field(body, "newPassword");

    if (CheckPassword(http, newPassword, "newPasswordRequired") is IResult error) return error;

    if (!string.IsNullOrEmpty(account.PasswordHash))
    {
      if (string.IsNullOrEmpty(currentPassword)) return Error(http, "currentPasswordRequired");
      if (!await Verify(hasher, account, currentPassword)) return Error(http, "currentPasswordIncorrect", 403);
    }

    account.PasswordHash = await hasher.HashAsync(newPassword!);
    account.UpdatedAt = DateTime.UtcNow;
    store.Sessions.RemoveRange(await store.Sessions.Where(s => s.User.Id == account.Id && s.Id != current.Id).ToListAsync());
    await store.SaveChangesAsync();
    await store.Recoveries.Where(r => r.AccountId == account.Id).ExecuteDeleteAsync();

    try
    {
      if (bonds.Get<IDeviceService>("device") is { } deviceService)
        await deviceService.DeleteOthersByUserId(account.Id, current.Id);
      else
        await store.Devices.Where(d => d.UserId == account.Id && d.Id != current.Id).ExecuteDeleteAsync();
    }
    catch (Exception) { /* Non-critical — password is already updated. */ }

    await Track(bonds, "user.password_changed", account.Id);
    return Results.Ok(new { success = true });
  }

  public static async Task<Dictionary<Guid, PublicProfile>> GetPublicProfiles(Store store, IEnumerable<Guid> userIds, CancellationToken cancel = default)
  {
    var ids = userIds.Distinct().ToArray();
    if (ids.Length == 0) return [];
    var rows = await store.Accounts.AsNoTracking()
      .Where(a => ids.Contains(a.Id))
      .Select(a => new
      {
        a.Id,
        a.Username,
        a.Name,
        a.Bio,
        IdentityBio = a.Identity != null ? a.Identity.Bio : null,
        a.Avatar
      })
      .ToListAsync(cancel);
    return rows.ToDictionary(r => r.Id, r => new PublicProfile(r.Id, r.Username, r.Name, r.Bio ?? r.IdentityBio, r.Avatar));
  }

  public static async Task<ProvisionUserResult> ProvisionUser(
    Store store,
    Passwords hasher,
    ProvisionUserInput input,
    Translation? translation = null,
    CancellationToken cancel = default)
  {
    ProvisionUserResult Failed(string reason, string errorKey, string? message = null, Guid? id = null, string maximum = "1024")
    {
      var resolved = message ?? Translate(translation, errorKey, new Dictionary<string, string>
      {
        ["min"] = MinPasswordLength.ToString(CultureInfo.InvariantCulture),
        ["max"] = maximum
      });
      return new("failed", Id: id, Reason: reason, ErrorKey: errorKey, Error: resolved);
    }

    if (input.Password != null)
    {
      if (input.Password.Length > MaxPasswordLength) return Failed("invalidPassword", "user.error.passwordTooLong");
      if (input.Password.Length < MinPasswordLength) return Failed("invalidPassword", "user.error.passwordTooShort");
    }

    var props = input.Props;
    var username = props.Username is { } rawUser ? Limited(rawUser.Trim(), MaxUsernameLength) : null;
    if (string.IsNullOrEmpty(username)) username = null;
    var email = props.Email is { Length: > 0 } rawEmail ? Limited(rawEmail.Trim().ToLowerInvariant(), MaxEmailLength) : null;
    if (string.IsNullOrEmpty(email)) email = null;

    if (email != null && !EmailPattern.IsMatch(email))
      return Failed("invalidProps", "resource.error.unknownError", "Error: User.email: Invalid email address");
    if (props.Avatar != null && props.Avatar.Length > MaxAvatarLength)
      return Failed("invalidProps", "resource.error.unknownError", $"Error: User.avatar: Too big: expected string to have <={MaxAvatarLength} characters");
    if (props.Bio != null && props.Bio.Length > MaxBioLength)
      return Failed("invalidProps", "resource.error.unknownError", $"Error: User.bio: Too big: expected string to have <={MaxBioLength} characters");

    if (username == null && email == null)
      return Failed("identityRequired", "user.error.identityRequired");

    if (username != null && !UsernamePattern.IsMatch(username))
      return Failed("invalidUsername", "user.error.usernameInvalid");

    if (input.CompleteId != null)
    {
      if (!Guid.TryParse(input.CompleteId, out var completeGuid))
        return Failed("completeTargetMissing", "user.error.completeTargetMissing");
      var target = await store.Accounts.AsNoTracking().SingleOrDefaultAsync(a => a.Id == completeGuid, cancel);
      if (target == null)
        return Failed("completeTargetMissing", "user.error.completeTargetMissing");
      if ((username != null && target.Username != username) || (email != null && target.Email != email))
        return Failed("completeIdentityMismatch", "user.error.completeIdentityMismatch");
      if (target.Identity != null)
        return Failed("completeNotOwned", "user.error.completeNotOwned");
      if (!string.IsNullOrEmpty(target.PasswordHash))
        return new("existing", Id: target.Id, Props: target.Profile(), HasPassword: true);
      if (input.Password == null)
        return new("existing", Id: target.Id, Props: target.Profile(), HasPassword: false);

      string completeHash;
      try { completeHash = await hasher.HashAsync(input.Password); }
      catch (PasswordLengthException) { return Failed("invalidPassword", "user.error.passwordTooLong", maximum: "72"); }
      catch (Exception) { return Failed("credentialsFailed", "user.error.failedToHashPassword", id: target.Id); }

      var swapped = await store.Accounts
        .Where(a => a.Id == completeGuid && a.PasswordHash == "")
        .ExecuteUpdateAsync(s => s.SetProperty(a => a.PasswordHash, completeHash), cancel);
      if (swapped == 1)
        return new("completed", Id: target.Id, Props: target.Profile(), HasPassword: true);

      var reloaded = await store.Accounts.AsNoTracking().SingleOrDefaultAsync(a => a.Id == completeGuid, cancel);
      if (reloaded == null)
        return new("partial", Id: completeGuid, Reason: "credentialsFailed", ErrorKey: "user.error.failedToCreateUser", Error: "The account changed while completing provisioning.", Recovery: new(completeGuid, true));
      return new("existing", Id: reloaded.Id, Props: reloaded.Profile(), HasPassword: !string.IsNullOrEmpty(reloaded.PasswordHash));
    }

    Account? byUsername = username != null ? await store.Accounts.AsNoTracking().SingleOrDefaultAsync(a => a.Username == username, cancel) : null;
    Account? byEmail = email != null ? await store.Accounts.AsNoTracking().SingleOrDefaultAsync(a => a.Email == email, cancel) : null;
    if (byUsername != null && byEmail != null && byUsername.Id != byEmail.Id)
      return Failed("conflict", "user.error.usernameEmailConflict");

    if ((byUsername ?? byEmail) is { } existing)
      return new("existing", Id: existing.Id, Props: existing.Profile(), HasPassword: !string.IsNullOrEmpty(existing.PasswordHash));

    var passwordHash = "";
    if (input.Password != null)
    {
      try { passwordHash = await hasher.HashAsync(input.Password); }
      catch (PasswordLengthException) { return Failed("invalidPassword", "user.error.passwordTooLong", maximum: "72"); }
      catch (Exception) { return Failed("credentialsFailed", "user.error.failedToHashPassword"); }
    }

    var now = DateTime.UtcNow;
    var account = new Account
    {
      Id = Guid.NewGuid(),
      Username = username,
      Email = email,
      Name = props.Name != null ? Limited(props.Name, MaxUsernameLength) : null,
      EmailVerified = props.EmailVerified,
      Avatar = props.Avatar,
      Bio = props.Bio,
      TwoFactorEnabled = props.TwoFactorEnabled,
      PasswordHash = passwordHash,
      CreatedAt = now,
      UpdatedAt = now
    };
    if (props.PlanKey != null || props.PlanExpiresAt != null || props.PlanAutoRenews != null)
    {
      account.Plan = new AccountPlan
      {
        AccountId = account.Id,
        PlanKey = props.PlanKey ?? "",
        PlanExpiresAt = props.PlanExpiresAt,
        PlanAutoRenews = props.PlanAutoRenews
      };
    }

    try
    {
      await using var tx = await store.Database.BeginTransactionAsync(cancel);
      store.Accounts.Add(account);
      await store.SaveChangesAsync(cancel);
      await tx.CommitAsync(cancel);
    }
    catch (Exception ex) when (Store.IsUniqueViolation(ex))
    {
      store.Entry(account).State = EntityState.Detached;
      var raced = (email != null ? await store.Accounts.AsNoTracking().SingleOrDefaultAsync(a => a.Email == email, cancel) : null)
        ?? (username != null ? await store.Accounts.AsNoTracking().SingleOrDefaultAsync(a => a.Username == username, cancel) : null);
      if (raced != null)
        return new("existing", Id: raced.Id, Props: raced.Profile(), HasPassword: !string.IsNullOrEmpty(raced.PasswordHash));
      return Failed("userNotCreated", "resource.error.unableToCreate", ex.Message);
    }
    catch (Exception ex)
    {
      store.Entry(account).State = EntityState.Detached;
      return Failed("userNotCreated", "resource.error.unableToCreate", ex.Message);
    }

    return new("created", Id: account.Id, Props: account.Profile(), HasPassword: passwordHash.Length > 0);
  }
}

public static class Accounts
{
  private static readonly Dictionary<string, (string Reason, string? Field)> FailureMap = new()
  {
    ["user.error.usernameInvalid"] = ("username-invalid", "username"),
    ["user.error.usernameUnavailable"] = ("username-taken", "username"),
    ["user.error.emailInvalid"] = ("email-invalid", "email"),
    ["user.error.emailAlreadyRegistered"] = ("email-taken", "email"),
    ["user.error.passwordRequired"] = ("password-required", "password"),
    ["user.error.passwordTooShort"] = ("password-too-short", "password"),
    ["user.error.passwordTooLong"] = ("password-too-long", "password"),
    ["user.error.invalidCredentials"] = ("invalid-credentials", null),
    ["user.error.invalidTwoFactorToken"] = ("two-factor-invalid", "twoFactorToken")
  };

  private static AccountResult MapFailure(int statusCode, string? errorKey, string? message, bool twoFactorRequired = false, Translation? translation = null)
  {
    if (statusCode == 206 || twoFactorRequired)
    {
      return new(
        Ok: false,
        Reason: "two-factor-required",
        Field: "twoFactorToken",
        Message: Users.Translate(translation, "user.error.twoFactorRequired"),
        StatusCode: 206,
        ErrorKey: "user.twoFactorRequired");
    }
    var key = errorKey ?? "";
    if (FailureMap.TryGetValue(key, out var mapped))
      return new(Ok: false, Reason: mapped.Reason, Field: mapped.Field, Message: message ?? "", StatusCode: statusCode, ErrorKey: key);
    return new(Ok: false, Reason: statusCode >= 500 ? "unavailable" : "invalid", Field: null, Message: message ?? "", StatusCode: statusCode, ErrorKey: key);
  }

  public static async Task<AccountResult> CreateAccount(
    CreateAccountInput input,
    HttpContext http,
    Store store,
    Passwords hasher,
    Sessions sessions,
    Bonds bonds,
    Translation? translation = null)
  {
    var payload = new JsonObject { ["password"] = input.Password };
    if (input.Username != null) payload["username"] = input.Username;
    if (input.Email != null) payload["email"] = input.Email;
    if (input.Name != null) payload["name"] = input.Name;
    if (input.DeviceName != null) payload["deviceName"] = input.DeviceName;
    var outcome = await Users.SignupCore(JsonSerializer.SerializeToElement(payload), http, store, hasher, sessions, bonds, translation);
    if (outcome.Props != null && outcome.AccessToken != null)
      return new(Ok: true, User: outcome.Props, Token: outcome.AccessToken, StatusCode: outcome.StatusCode);
    return MapFailure(outcome.StatusCode, outcome.ErrorKey, outcome.ErrorMessage, translation: translation);
  }

  public static async Task<AccountResult> SignIn(
    SignInInput input,
    HttpContext http,
    Store store,
    Passwords hasher,
    Sessions sessions,
    Bonds bonds,
    TimeProvider clock,
    PushNotifications? push = null,
    Translation? translation = null)
  {
    var payload = new JsonObject { ["password"] = input.Password };
    if (input.Username != null) payload["username"] = input.Username;
    if (input.Email != null) payload["email"] = input.Email;
    if (input.TwoFactorToken != null) payload["twoFactorToken"] = input.TwoFactorToken;
    if (input.DeviceName != null) payload["deviceName"] = input.DeviceName;
    var outcome = await Users.LoginCore(JsonSerializer.SerializeToElement(payload), http, store, hasher, sessions, bonds, clock, push, translation, allowResetToken: false);
    if (outcome.Props != null && outcome.AccessToken != null)
      return new(Ok: true, User: outcome.Props, Token: outcome.AccessToken, StatusCode: outcome.StatusCode);
    return MapFailure(outcome.StatusCode, outcome.ErrorKey, outcome.ErrorMessage, outcome.TwoFactorRequired, translation);
  }

  public static async Task<bool> CheckPassword(Guid userId, string? password, Store store, Passwords hasher)
  {
    if (string.IsNullOrEmpty(password)) return false;
    var account = await store.Accounts.AsNoTracking().SingleOrDefaultAsync(a => a.Id == userId);
    if (account != null && !string.IsNullOrEmpty(account.PasswordHash))
      return await Users.Verify(hasher, account, password);
    await Users.RejectPasswordless(hasher);
    return false;
  }

  public static async Task<string> IssueSession(Guid userId, HttpContext http, Store store, Sessions sessions, string? deviceName = null)
  {
    var account = await store.Accounts.SingleOrDefaultAsync(a => a.Id == userId)
      ?? throw new InvalidOperationException("issueSession: user account not found.");
    var (token, _) = await sessions.Issue(http, account, deviceName);
    if (string.IsNullOrEmpty(token)) throw new InvalidOperationException("issueSession: the bonded JWT provider signed no token");
    return token;
  }
}
