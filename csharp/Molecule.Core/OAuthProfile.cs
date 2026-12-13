using Microsoft.Extensions.Configuration;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public interface IOAuthVerifier
{
  Task<JsonObject?> Verify(string code, string? verifier = null, string? redirectUri = null);
}

public class OAuthHttpException(string message, int? status = null, string? providerError = null) : InvalidOperationException(message)
{
  public int? Status { get; } = status;
  internal string? ProviderError { get; } = providerError;
}

public sealed class SigningKeyRequestError(string message) : InvalidOperationException(message);

internal sealed class OAuthResponseHttpException(string message, int status, JsonNode? data) : Exception(message)
{
  public int Status { get; } = status;
  public new JsonNode? Data { get; } = data;
}

internal sealed class OAuthConfigurationError(string message) : Exception(message);
internal sealed class OAuthTransportError(string message) : Exception(message);
internal sealed class OAuthResponseError(string message) : Exception(message);
internal sealed class OAuthGrantRejected(string message) : Exception(message);

internal static class OAuthTelemetry
{
  private sealed class Error(string message) : Exception(message);

  internal static Task Track(AnalyticsApi? analytics, string bond, string operation, string errorName, string message)
  {
    if (analytics == null) return Task.CompletedTask;
    Exception failure = errorName switch
    {
      "OAuthConfigurationError" => new OAuthConfigurationError(message),
      "OAuthTransportError" => new OAuthTransportError(message),
      "OAuthResponseError" => new OAuthResponseError(message),
      "OAuthGrantRejected" => new OAuthGrantRejected(message),
      _ => new Error(message)
    };
    return analytics.TrackBondFailure(bond, operation, failure);
  }
}

public sealed class OAuthProfile(
  string name,
  IConfiguration config,
  HttpClient http,
  AnalyticsApi? analytics = null,
  ILogSink? logger = null,
  TimeProvider? clock = null) : IOAuthVerifier
{
  private static readonly Dictionary<string, (string Brand, string Token, string User)> Providers = new()
  {
    ["google"] = ("Google", "https://www.googleapis.com/oauth2/v4/token", "https://www.googleapis.com/oauth2/v3/userinfo"),
    ["github"] = ("GitHub", "https://github.com/login/oauth/access_token", "https://api.github.com/user"),
    ["gitlab"] = ("GitLab", "https://gitlab.com/oauth/token", "https://gitlab.com/api/v4/user"),
    ["discord"] = ("Discord", "https://discord.com/api/oauth2/token", "https://discord.com/api/users/@me"),
    ["facebook"] = ("Facebook", "https://graph.facebook.com/oauth/access_token", "https://graph.facebook.com/me?fields=id,name,email,picture.type(large)"),
    ["linkedin"] = ("LinkedIn", "https://www.linkedin.com/oauth/v2/accessToken", "https://api.linkedin.com/v2/userinfo"),
    ["slack"] = ("Slack", "https://slack.com/api/openid.connect.token", "https://slack.com/api/openid.connect.userInfo"),
    ["twitter"] = ("Twitter", "https://api.twitter.com/2/oauth2/token", "https://api.twitter.com/2/users/me")
  };
  private static readonly Regex Base64UrlPattern = new("^[A-Za-z0-9_-]+$", RegexOptions.Compiled);
  private OAuthApple? apple;
  private OAuthMicrosoft? microsoft;

  public static bool Supports(string name) => Providers.ContainsKey(name) || name is "apple" or "microsoft";

  internal static string FormEncodeValue(string value) =>
    Uri.EscapeDataString(value).Replace("%20", "+").Replace("~", "%7E").Replace("%2A", "*");

  internal static string FormEncode(IEnumerable<KeyValuePair<string, string?>> fields, bool includeEmpty = false) =>
    string.Join("&", fields
      .Where(p => includeEmpty ? p.Value != null : !string.IsNullOrEmpty(p.Value))
      .Select(p => FormEncodeValue(p.Key) + "=" + FormEncodeValue(p.Value!)));

  internal static bool IsPrintableAsciiToken(string? token) =>
    !string.IsNullOrEmpty(token) && token.All(c => c >= '!' && c <= '~');

  internal static byte[] DecodeBase64Url(string segment)
  {
    if (string.IsNullOrEmpty(segment) || !Base64UrlPattern.IsMatch(segment))
      throw new InvalidOperationException("Invalid JWT segment");
    try { return Microsoft.AspNetCore.WebUtilities.WebEncoders.Base64UrlDecode(segment); }
    catch (FormatException) { throw new InvalidOperationException("Invalid JWT segment"); }
  }

  public static OAuthHttpException SanitizeError(object? error, params string?[] secrets)
  {
    var message = error is Exception ex ? ex.Message : error?.ToString() ?? "undefined";
    int? status = error switch
    {
      OAuthResponseHttpException httpErr => httpErr.Status,
      HttpFailure failure => failure.Response?.Status,
      HttpRequestException { StatusCode: { } code } => (int)code,
      _ => null
    };
    return SanitizeError(message, status, secrets);
  }

  public static OAuthHttpException SanitizeError(string message, int? status, params string?[] secrets)
  {
    var values = new HashSet<string>(StringComparer.Ordinal);
    foreach (var secret in secrets)
    {
      if (string.IsNullOrEmpty(secret)) continue;
      values.Add(secret);
      values.Add(FormEncodeValue(secret));
    }
    var ordered = values.OrderByDescending(v => v.Length).ToArray();
    var marker = ordered.Any(v => "[REDACTED]".Contains(v, StringComparison.Ordinal)) ? "" : "[REDACTED]";
    var redacted = message;
    foreach (var value in ordered) redacted = redacted.Replace(value, marker, StringComparison.Ordinal);
    return new OAuthHttpException(redacted, status);
  }

  internal static async Task<JsonNode?> SendJson(HttpClient http, string url, string? authorization, string? body = null)
  {
    using var request = new HttpRequestMessage(body == null ? HttpMethod.Get : HttpMethod.Post, url);
    if (body != null)
    {
      request.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(body));
      request.Content.Headers.ContentType = new("application/x-www-form-urlencoded");
    }
    request.Headers.Accept.ParseAdd("application/json");
    if (authorization != null) request.Headers.Add("Authorization", authorization);
    using var deadline = new CancellationTokenSource(15000);
    using var response = await http.SendAsync(request, deadline.Token);
    var status = (int)response.StatusCode;
    if (status is 301 or 302 or 303 or 307 or 308) throw new HttpRequestException("fetch failed");
    var raw = await response.Content.ReadAsStringAsync(deadline.Token);
    JsonNode? parsed = null;
    if (!string.IsNullOrEmpty(raw))
    {
      try { parsed = JsonNode.Parse(raw); }
      catch (JsonException) { parsed = null; }
    }
    if (!response.IsSuccessStatusCode)
      throw new OAuthResponseHttpException($"HTTP {status}: {response.ReasonPhrase}", status, parsed);
    return parsed;
  }

  private string? Setting(string suffix, string? fallback = null) =>
    config["OAUTH_" + name.ToUpperInvariant() + "_" + suffix] is { Length: > 0 } value ? value : fallback;

  private static string? Text(JsonNode? n) =>
    n?.GetValueKind() == JsonValueKind.String && n!.GetValue<string>().Length > 0 ? n!.GetValue<string>() : null;

  private static bool Yes(JsonNode? n) => n?.GetValueKind() == JsonValueKind.True;
  private static bool No(JsonNode? n) => n?.GetValueKind() == JsonValueKind.False;

  private static bool IsJsFalsy(JsonNode? node) => node switch
  {
    null => true,
    JsonValue v when v.GetValueKind() == JsonValueKind.Null => true,
    JsonValue v when v.GetValueKind() == JsonValueKind.False => true,
    JsonValue v when v.GetValueKind() == JsonValueKind.String => v.GetValue<string>().Length == 0,
    JsonValue v when v.GetValueKind() == JsonValueKind.Number => v.Deserialize<double>() is var num && (num == 0 || double.IsNaN(num)),
    _ => false
  };

  private static bool IsCodeRejection(string provider, JsonNode? data, out string? errorCode)
  {
    errorCode = null;
    if (provider == "github" || data is not JsonObject obj) return false;
    var errNode = obj["error"];
    var errText = Text(errNode);
    switch (provider)
    {
      case "facebook":
        if (errText == "invalid_grant") { errorCode = errText; return true; }
        if (errNode is JsonObject graphErr &&
            Text(graphErr["type"]) == "OAuthException" &&
            graphErr["code"]?.GetValueKind() == JsonValueKind.Number &&
            graphErr["code"]!.Deserialize<double>() == 100 &&
            graphErr["error_subcode"]?.GetValueKind() == JsonValueKind.Number &&
            graphErr["error_subcode"]!.Deserialize<double>() is 36007 or 36008 or 36009)
          return true;
        return false;
      case "slack":
        if (errText is "invalid_grant" or "invalid_code" or "code_already_used") { errorCode = errText; return true; }
        return false;
      case "twitter":
        if (errText == "invalid_grant") { errorCode = errText; return true; }
        if (errText == "invalid_request")
        {
          var descNode = obj["error_description"];
          var desc = descNode == null || descNode.GetValueKind() == JsonValueKind.Null
            ? ""
            : descNode.GetValueKind() == JsonValueKind.String ? descNode.GetValue<string>() : descNode.ToJsonString();
          if (Regex.IsMatch(desc, "authorization code", RegexOptions.IgnoreCase)) { errorCode = errText; return true; }
        }
        return false;
      default:
        if (errText == "invalid_grant") { errorCode = errText; return true; }
        return false;
    }
  }

  public async Task<JsonObject?> Verify(string code, string? verifier = null, string? redirectUri = null)
  {
    if (name == "apple") return await (apple ??= new OAuthApple(config, http, clock, analytics, logger)).Verify(code, verifier, redirectUri);
    if (name == "microsoft") return await (microsoft ??= new OAuthMicrosoft(config, http, null, clock, analytics, logger)).Verify(code, verifier, redirectUri);

    var (brand, tokenUrl, userUrl) = Providers[name];
    var operation = "exchangeCodeForTokens";
    var failureName = "OAuthTransportError";
    string? token = null;
    var basicCredentials = name == "twitter"
      ? Convert.ToBase64String(Encoding.UTF8.GetBytes((config["OAUTH_TWITTER_CLIENT_ID"] ?? "undefined") + ":" + (config["OAUTH_TWITTER_CLIENT_SECRET"] ?? "undefined")))
      : null;

    try
    {
      string? client = Setting("CLIENT_ID"), secret = Setting("CLIENT_SECRET");
      if (name is not ("google" or "twitter") && (client == null || secret == null))
      {
        if (name != "gitlab") failureName = "OAuthConfigurationError";
        throw new InvalidOperationException("The OAuth client ID and secret are required" + (name == "gitlab" ? "." : ""));
      }
      if (string.IsNullOrEmpty(redirectUri)) redirectUri = config["APP_ORIGIN"];
      Dictionary<string, string?> fields = name switch
      {
        "linkedin" => new() { { "grant_type", "authorization_code" }, { "code", code }, { "redirect_uri", redirectUri }, { "client_id", client }, { "client_secret", secret } },
        "facebook" => new() { { "client_id", client }, { "client_secret", secret }, { "code", code }, { "redirect_uri", redirectUri } },
        _ => new() { { "client_id", client }, { "client_secret", name == "twitter" ? null : secret }, { "code", code }, { "code_verifier", verifier }, { "grant_type", "authorization_code" }, { "redirect_uri", redirectUri } }
      };
      var auth = basicCredentials != null ? "Basic " + basicCredentials : null;
      var body = FormEncode(fields);
      var rawGrant = await SendJson(http, Setting("TOKEN_URL", tokenUrl)!, auth, body);
      failureName = "OAuthResponseError";
      if (rawGrant is not JsonObject grant) throw new InvalidOperationException("Invalid OAuth token response");

      var tokenErrorCode = Text(grant["error"]);
      if (name == "slack" && No(grant["ok"]) && tokenErrorCode is "invalid_client" or "invalid_client_id" or "bad_client_secret")
      {
        failureName = "OAuthConfigurationError";
        throw new InvalidOperationException("Slack OAuth configuration rejected: " + tokenErrorCode);
      }

      var rawToken = name == "slack" && No(grant["ok"]) ? null : grant["access_token"];
      if (IsJsFalsy(rawToken))
      {
        var noTokenFailureName = name switch
        {
          "facebook" => "OAuthResponseError",
          "github" => tokenErrorCode == "bad_verification_code" ? "OAuthGrantRejected" : "OAuthResponseError",
          "slack" => tokenErrorCode is "invalid_grant" or "invalid_code" or "code_already_used" ? "OAuthGrantRejected" : "OAuthResponseError",
          _ => tokenErrorCode == "invalid_grant" ? "OAuthGrantRejected" : "OAuthResponseError"
        };
        await OAuthTelemetry.Track(analytics, "oauth-" + name, operation, noTokenFailureName, "Token response contained no access token");
        if (name == "slack") logger?.Write(Severity.Warn, $"{brand} OAuth token response had no access_token", new { error = tokenErrorCode });
        else logger?.Write(Severity.Warn, $"{brand} OAuth token response had no access_token");
        return null;
      }

      token = Text(rawToken);
      if (!IsPrintableAsciiToken(token)) throw new InvalidOperationException("Invalid OAuth access token");

      operation = "getUserInfo";
      failureName = "OAuthTransportError";
      var user = Setting("USER_URL", userUrl)!;
      if (name == "twitter" && Uri.TryCreate(user, UriKind.Absolute, out var parsedUser) &&
          parsedUser.Scheme is "http" or "https" &&
          !Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(parsedUser.Query).ContainsKey("user.fields"))
      {
        user = OAuthClient.WithQuery(parsedUser, new() { { "user.fields", "description,profile_image_url" } });
      }
      var rawUser = await SendJson(http, user, "Bearer " + token);
      failureName = "OAuthResponseError";
      var data = rawUser as JsonObject;
      if (name == "twitter") data = data?["data"] as JsonObject;
      if (name == "slack" && No(data?["ok"])) throw new InvalidOperationException("Slack userInfo request was rejected");
      var idField = data?[name is "slack" or "google" or "linkedin" ? "sub" : "id"];
      var id = Text(idField);
      if (name is "github" or "gitlab" && idField?.GetValueKind() == JsonValueKind.Number && idField.Deserialize<double>() is > 0 and <= 9007199254740991 and var number && double.IsInteger(number))
        id = number.ToString("0", CultureInfo.InvariantCulture);
      if (data == null || string.IsNullOrWhiteSpace(id)) throw new InvalidOperationException(brand + " profile has no valid user ID");

      string? Get(string key) => Text(data[key]);
      var email = Get("email");
      string? display = Get("name"), avatar = null, bio = null, handle = email;
      bool verified = false;
      switch (name)
      {
        case "google":
        case "linkedin":
        case "slack":
          if (display == null || name == "slack" && string.IsNullOrWhiteSpace(display))
          {
            display = string.Join(" ", new[] { Get("given_name"), Get("family_name") }.Where(s => name == "slack" ? !string.IsNullOrWhiteSpace(s) : s != null));
            if (name != "slack") display = display.Trim();
          }
          verified = Yes(data["email_verified"]) || name == "google" && Yes(data["verified_email"]);
          avatar = Get("picture");
          if (name == "slack")
          {
            avatar ??= Get("https://slack.com/user_image_512") ?? Get("https://slack.com/user_image_192");
            handle ??= display == "" ? null : display;
          }
          break;
        case "discord":
          handle = Get("username");
          display = Get("global_name") ?? handle;
          verified = Yes(data["verified"]);
          if (Get("avatar") is { } hash) avatar = $"https://cdn.discordapp.com/avatars/{NativeHttpProvider.Encode(id)}/{NativeHttpProvider.Encode(hash)}.png";
          break;
        case "facebook":
          if (data["picture"] is JsonObject picture && picture["data"] is JsonObject image && !Yes(image["is_silhouette"]))
            avatar = Text(image["url"]);
          break;
        case "twitter":
          handle = Get("username");
          bio = Get("description");
          if (Get("profile_image_url") is { } imageUrl) avatar = new Regex("_normal").Replace(imageUrl, "_400x400", 1);
          break;
        case "github":
        case "gitlab":
          handle = Get(name == "github" ? "login" : "username");
          bio = Get("bio");
          avatar = Get("avatar_url");
          if (name == "github")
          {
            verified = email != null;
            try
            {
              var rawEmails = await SendJson(http, Setting("EMAILS_URL", "https://api.github.com/user/emails")!, "Bearer " + token);
              if (rawEmails is not JsonArray emails) throw new InvalidOperationException("Invalid email list");
              var chosen = emails.OfType<JsonObject>()
                .Where(e => Yes(e["verified"]) && Text(e["email"]) != null)
                .OrderByDescending(e => Yes(e["primary"]))
                .Select(e => Text(e["email"]))
                .FirstOrDefault();
              if (chosen != null)
              {
                email = chosen;
                verified = true;
              }
            }
            catch (Exception e)
            {
              await OAuthTelemetry.Track(analytics, "oauth-github", "getEmails", "Error", "Email lookup failed");
              int? emailStatus = e is OAuthResponseHttpException httpErr
                ? httpErr.Status
                : e is HttpFailure hf
                  ? hf.Response?.Status
                  : e is HttpRequestException { StatusCode: { } sc } ? (int)sc : null;
              logger?.Write(Severity.Warn, "GitHub OAuth email lookup failed; continuing without a provider email", new { status = emailStatus });
            }
          }
          else if (Get("confirmed_at") is { } confirmed)
          {
            verified = Regex.IsMatch(confirmed, @"^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\z") &&
              DateOnly.TryParseExact(confirmed[..10], "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _);
          }
          break;
      }

      var result = new JsonObject
      {
        ["username"] = (handle ?? id) + "@" + name,
        ["emailVerified"] = email != null && verified,
        ["oauthServer"] = name,
        ["oauthId"] = id,
        ["oauthData"] = data.DeepClone()
      };
      if (!string.IsNullOrEmpty(display)) result["name"] = display;
      if (avatar != null) result["avatar"] = avatar;
      if (email != null) result["email"] = email;
      if (bio != null) result["bio"] = bio;
      return result;
    }
    catch (Exception error)
    {
      if (operation == "exchangeCodeForTokens" &&
          error is OAuthResponseHttpException { Status: 400 } rejection &&
          IsCodeRejection(name, rejection.Data, out var rejectionError))
      {
        await OAuthTelemetry.Track(analytics, "oauth-" + name, operation, "OAuthGrantRejected", "Authorization code rejected");
        if (name == "facebook") logger?.Write(Severity.Warn, $"{brand} OAuth code exchange rejected");
        else logger?.Write(Severity.Warn, $"{brand} OAuth code exchange rejected", new { error = rejectionError });
        return null;
      }

      string? clientSecret = Setting("CLIENT_SECRET");
      string?[] secrets = name switch
      {
        "facebook" or "linkedin" => new[] { clientSecret, code, token },
        "twitter" => new[] { clientSecret, code, verifier, token, basicCredentials },
        _ => new[] { clientSecret, code, verifier, token }
      };
      var safe = SanitizeError(error, secrets);
      await OAuthTelemetry.Track(analytics, "oauth-" + name, operation, failureName, "OAuth provider request failed");
      logger?.Write(Severity.Error, $"{brand} OAuth verify error:", safe.Message);
      throw safe;
    }
  }
}
