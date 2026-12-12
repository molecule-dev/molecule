defmodule Molecule.OAuth do
  @moduledoc "Named OAuth providers. Rejected grants return nil, infrastructure failures raise."
  @type params :: %{required(String.t()) => String.t()}
  @type user :: %{
          required(:username) => String.t(),
          required(:oauthServer) => String.t(),
          required(:oauthId) => String.t(),
          required(:oauthData) => map(),
          optional(:name) => String.t(),
          optional(:avatar) => String.t(),
          optional(:bio) => String.t(),
          optional(:email) => String.t(),
          optional(:emailVerified) => boolean()
        }
  @callback server_name() :: String.t()
  @callback get_authorize_url(keyword(), params()) :: String.t() | nil
  @callback verify(keyword(), String.t(), String.t() | nil, String.t() | nil) :: user() | nil
  @optional_callbacks get_authorize_url: 2

  def register(mod, opts \\ []), do: Molecule.Bond.bond("oauth", mod.server_name(), {mod, opts})

  def get_authorize_url(name, params) do
    {mod, opts} = Molecule.Bond.fetch!("oauth", name)
    if function_exported?(mod, :get_authorize_url, 2), do: mod.get_authorize_url(opts, params)
  end

  def verify(name, code, verifier \\ nil, redirect \\ nil) do
    {mod, opts} = Molecule.Bond.fetch!("oauth", name)
    mod.verify(opts, code, verifier, redirect)
  end
end

defmodule Molecule.OAuth.Exchange do
  @moduledoc false
  alias Molecule.HTTP

  defmodule Error do
    defexception [:message, :status]
  end

  defp text(v) when is_binary(v) and v != "", do: v
  defp text(_), do: nil
  defp present(v), do: is_binary(v) and String.trim(v) != ""

  defp setting(config, key), do: text(raw(config, key))

  defp raw(config, key) do
    var =
      if key == "APP_ORIGIN", do: key, else: "OAUTH_" <> String.upcase(config.key) <> "_" <> key

    if config.env, do: config.env[key], else: System.get_env(var)
  end

  defp form(items),
    do:
      items
      |> Enum.filter(fn {_, v} -> text(v) end)
      |> URI.encode_query()
      |> String.replace("~", "%7E")
      |> String.replace("%2A", "*")

  defp merge(url, items) do
    old = URI.query_decoder(url.query || "") |> Enum.to_list()

    pairs =
      Enum.reduce(items, old, fn {k, v}, acc ->
        if text(v) do
          case Enum.find_index(acc, &(elem(&1, 0) == k)) do
            nil -> acc ++ [{k, v}]
            i -> List.insert_at(Enum.reject(acc, &(elem(&1, 0) == k)), i, {k, v})
          end
        else
          acc
        end
      end)

    URI.to_string(%{url | query: form(pairs), path: url.path || "/"})
  end

  def authorize(c, p) do
    if id = setting(c, "CLIENT_ID") do
      unless present(p["state"]), do: raise(ArgumentError, "OAuth state is required")
      url = URI.parse(setting(c, "AUTHORIZE_URL") || c.authorize)

      if c.key == "github" && url.userinfo,
        do: raise(ArgumentError, "OAuth authorize endpoint cannot include credentials")

      if url.scheme not in ["http", "https"] || !text(url.host) || url.userinfo,
        do: raise(ArgumentError, "OAuth authorize endpoint requires HTTP or HTTPS")

      client = [{"client_id", id}, {"redirect_uri", p["redirectUri"]}]
      response = [{"response_type", "code"}]
      state = {"state", p["state"]}
      scope = {"scope", c.scope}

      params =
        case c.key do
          "github" -> client ++ [state, scope]
          "gitlab" -> client ++ response ++ [state, scope]
          k when k in ["linkedin", "twitter"] -> response ++ client ++ [scope, state]
          _ -> client ++ response ++ [scope, state]
        end

      pkce =
        if c.key not in ["facebook", "linkedin"] && text(p["codeChallenge"]),
          do: [
            {"code_challenge", p["codeChallenge"]},
            {"code_challenge_method", p["codeChallengeMethod"] || "S256"}
          ],
          else: []

      merge(url, params ++ pkce)
    end
  end

  defp exchange(c, code, verifier, redirect) do
    id = setting(c, "CLIENT_ID")
    secret = setting(c, "CLIENT_SECRET")

    if c.key not in ["twitter", "google"] && (!id || !secret),
      do:
        raise(
          Error,
          "The OAuth client ID and secret are required" <>
            if(c.key == "gitlab", do: ".", else: "")
        )

    client = {"client_id", id}
    credential = {"client_secret", secret}
    auth = {"code", code}
    grant = {"grant_type", "authorization_code"}
    callback = {"redirect_uri", text(redirect) || setting(c, "APP_ORIGIN")}
    proof = {"code_verifier", verifier}

    fields =
      case c.key do
        "linkedin" -> [grant, auth, callback, client, credential]
        "facebook" -> [client, credential, auth, callback]
        "twitter" -> [client, auth, proof, grant, callback]
        _ -> [client, credential, auth, proof, grant, callback]
      end

    headers = %{
      "accept" => "application/json",
      "content-type" => "application/x-www-form-urlencoded"
    }

    headers =
      if c.key == "twitter",
        do:
          Map.put(
            headers,
            "Authorization",
            "Basic " <>
              Base.encode64(
                (raw(c, "CLIENT_ID") || "undefined") <>
                  ":" <> (raw(c, "CLIENT_SECRET") || "undefined")
              )
          ),
        else: headers

    data =
      HTTP.post(setting(c, "TOKEN_URL") || c.token, form(fields),
        headers: headers,
        redirect: "error",
        timeout: 15000
      ).data

    token = data["access_token"]

    cond do
      c.key == "slack" and data["ok"] == false and
          data["error"] in ~w(invalid_client invalid_client_id bad_client_secret) ->
        raise Error, "Slack OAuth configuration rejected: " <> data["error"]

      token in [nil, "", false, 0] or (c.key == "slack" and data["ok"] == false) ->
        rejected =
          rejected?(c.key, data["error"]) or
            (c.key == "github" and data["error"] == "bad_verification_code")

        report(
          c,
          "exchangeCodeForTokens",
          if(rejected, do: "OAuthGrantRejected", else: "OAuthResponseError")
        )

        nil

      !is_binary(token) or !Regex.match?(~r/\A[\x21-\x7e]+\z/, token) ->
        raise Error, "Invalid OAuth access token"

      true ->
        token
    end
  end

  defp rejected?("github", _), do: false
  defp rejected?("slack", code), do: code in ~w(invalid_code invalid_grant code_already_used)

  defp rejected?("facebook", %{"type" => "OAuthException", "code" => 100, "error_subcode" => n}),
    do: n in 36007..36009

  defp rejected?(_, code), do: code == "invalid_grant"

  defp report(c, operation, name),
    do:
      Molecule.Analytics.track_bond_failure(%{
        bond: "oauth-" <> c.key,
        operation: operation,
        error: %{name: name}
      })

  defp run(c, operation, secrets, fun) do
    fun.()
  rescue
    e ->
      response = Map.get(e, :response) || %{}
      data = if is_map(response[:data]), do: response.data, else: %{}

      twitter =
        c.key == "twitter" and data["error"] == "invalid_request" and
          Regex.match?(~r/authorization code/i, text(data["error_description"]) || "")

      if operation == "exchangeCodeForTokens" and response[:status] == 400 and
           (rejected?(c.key, data["error"]) or twitter) do
        report(c, operation, "OAuthGrantRejected")
        nil
      else
        kind =
          cond do
            !is_struct(e, Error) -> "OAuthTransportError"
            String.contains?(Exception.message(e), "client ID") -> "OAuthConfigurationError"
            true -> "OAuthResponseError"
          end

        report(c, operation, kind)

        values =
          secrets
          |> Enum.filter(&text/1)
          |> Enum.flat_map(fn v -> [v, String.replace_prefix(form([{"v", v}]), "v=", "")] end)
          |> Enum.uniq()
          |> Enum.sort_by(&byte_size/1, :desc)

        marker = if String.contains?("[REDACTED]", values), do: "", else: "[REDACTED]"
        msg = Enum.reduce(values, Exception.message(e), &String.replace(&2, &1, marker))
        raise Error, message: msg, status: response[:status]
      end
  end

  def verify(c, code, verifier, redirect) do
    secrets = [setting(c, "CLIENT_SECRET"), code, verifier]

    if token =
         run(c, "exchangeCodeForTokens", secrets, fn -> exchange(c, code, verifier, redirect) end) do
      run(c, "getUserInfo", [token | secrets], fn ->
        opts = [
          headers: %{"accept" => "application/json", "authorization" => "Bearer " <> token},
          redirect: "error",
          timeout: 15000
        ]

        url = setting(c, "USER_URL") || c.user

        url =
          if c.key == "twitter",
            do: merge(URI.parse(url), [{"user.fields", "description,profile_image_url"}]),
            else: url

        data = HTTP.get(url, opts).data

        if c.key == "slack" and data["ok"] == false,
          do: raise(Error, "Slack userInfo request was rejected")

        profile(c, if(c.key == "twitter", do: data["data"], else: data), opts)
      end)
    end
  end

  defp primary(c, opts) do
    list = HTTP.get(setting(c, "EMAILS_URL") || "https://api.github.com/user/emails", opts).data
    verified = Enum.filter(list, &(is_map(&1) && &1["verified"] === true && text(&1["email"])))
    chosen = Enum.find(verified, List.first(verified), &(&1["primary"] === true))
    chosen["email"]
  rescue
    _ -> nil
  end

  defp confirmed?(v) do
    is_binary(v) and !String.starts_with?(v, "0000-") and
      Regex.match?(
        ~r/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)\z/,
        v
      ) and match?({:ok, _, _}, DateTime.from_iso8601(v))
  end

  defp component(v), do: URI.encode(v, fn c -> URI.char_unreserved?(c) or c in ~c"!'()*" end)

  defp avatar(k, d, id) do
    case k do
      key when key in ~w(github gitlab) ->
        text(d["avatar_url"])

      "discord" ->
        if hash = text(d["avatar"]),
          do:
            "https://cdn.discordapp.com/avatars/" <>
              component(id) <> "/" <> component(hash) <> ".png"

      "twitter" ->
        if url = text(d["profile_image_url"]),
          do: String.replace(url, "_normal", "_400x400", global: false)

      "facebook" ->
        case d["picture"] do
          %{"data" => p} when is_map(p) -> if p["is_silhouette"] !== true, do: text(p["url"])
          _ -> nil
        end

      "slack" ->
        text(d["picture"]) || text(d["https://slack.com/user_image_512"]) ||
          text(d["https://slack.com/user_image_192"])

      _ ->
        text(d["picture"])
    end
  end

  defp profile(c, d, opts) do
    k = c.key
    oidc = k in ~w(slack google linkedin)
    id = if is_map(d), do: d[if(oidc, do: "sub", else: "id")]

    unless present(id) or
             (k in ~w(github gitlab) and is_integer(id) and id in 1..9_007_199_254_740_991),
           do: raise(Error, c.label <> " profile has no valid user ID")

    id = to_string(id)
    email = if k == "github", do: primary(c, opts) || text(d["email"]), else: text(d["email"])

    verified =
      email != nil and
        case k do
          "github" -> true
          "gitlab" -> confirmed?(d["confirmed_at"])
          "discord" -> d["verified"] === true
          "google" -> d["email_verified"] === true or d["verified_email"] === true
          key when key in ["linkedin", "slack"] -> d["email_verified"] === true
          _ -> false
        end

    name =
      cond do
        k == "discord" ->
          text(d["global_name"]) || text(d["username"])

        oidc ->
          parts =
            [d["given_name"], d["family_name"]]
            |> Enum.filter(&text/1)
            |> Enum.join(" ")
            |> String.trim()
            |> text()

          if k == "slack" and !present(d["name"]), do: parts, else: text(d["name"]) || parts

        true ->
          text(d["name"])
      end

    handle =
      case k do
        "github" -> text(d["login"])
        key when key in ~w(gitlab twitter discord) -> text(d["username"])
        "slack" -> email || name
        _ -> email
      end

    bio =
      case k do
        "twitter" -> text(d["description"])
        key when key in ~w(gitlab github) -> text(d["bio"])
        _ -> nil
      end

    %{
      username: (handle || id) <> "@" <> k,
      name: name,
      bio: bio,
      avatar: avatar(k, d, id),
      email: email,
      emailVerified: verified,
      oauthServer: k,
      oauthData: d,
      oauthId: id
    }
    |> Map.reject(fn {_, v} -> is_nil(v) end)
  end
end

for {mod, config} <- [
      {Molecule.OAuth.GitHub,
       %{
         token: "https://github.com/login/oauth/access_token",
         user: "https://api.github.com/user",
         authorize: "https://github.com/login/oauth/authorize",
         label: "GitHub",
         key: "github",
         scope: "read:user user:email"
       }},
      {Molecule.OAuth.GitLab,
       %{
         token: "https://gitlab.com/oauth/token",
         user: "https://gitlab.com/api/v4/user",
         authorize: "https://gitlab.com/oauth/authorize",
         label: "GitLab",
         key: "gitlab",
         scope: "read_user"
       }},
      {Molecule.OAuth.Discord,
       %{
         authorize: "https://discord.com/oauth2/authorize",
         token: "https://discord.com/api/oauth2/token",
         user: "https://discord.com/api/users/@me",
         label: "Discord",
         key: "discord",
         scope: "identify email"
       }},
      {Molecule.OAuth.Facebook,
       %{
         authorize: "https://www.facebook.com/dialog/oauth",
         token: "https://graph.facebook.com/oauth/access_token",
         user: "https://graph.facebook.com/me?fields=id,name,email,picture.type(large)",
         label: "Facebook",
         key: "facebook",
         scope: "email,public_profile"
       }},
      {Molecule.OAuth.Google,
       %{
         authorize: "https://accounts.google.com/o/oauth2/v2/auth",
         token: "https://www.googleapis.com/oauth2/v4/token",
         user: "https://www.googleapis.com/oauth2/v3/userinfo",
         label: "Google",
         key: "google",
         scope: "openid email profile"
       }},
      {Molecule.OAuth.LinkedIn,
       %{
         authorize: "https://www.linkedin.com/oauth/v2/authorization",
         token: "https://www.linkedin.com/oauth/v2/accessToken",
         user: "https://api.linkedin.com/v2/userinfo",
         label: "LinkedIn",
         key: "linkedin",
         scope: "openid profile email"
       }},
      {Molecule.OAuth.Slack,
       %{
         authorize: "https://slack.com/openid/connect/authorize",
         token: "https://slack.com/api/openid.connect.token",
         user: "https://slack.com/api/openid.connect.userInfo",
         label: "Slack",
         key: "slack",
         scope: "openid profile email"
       }},
      {Molecule.OAuth.Twitter,
       %{
         authorize: "https://x.com/i/oauth2/authorize",
         token: "https://api.twitter.com/2/oauth2/token",
         user: "https://api.twitter.com/2/users/me",
         label: "Twitter",
         key: "twitter",
         scope: "users.read tweet.read"
       }}
    ] do
  defmodule mod do
    @behaviour Molecule.OAuth
    @config config
    def server_name, do: @config.key

    def get_authorize_url(opts, params),
      do: Molecule.OAuth.Exchange.authorize(Map.put(@config, :env, opts[:env]), params)

    def verify(opts, code, verifier, redirect),
      do:
        Molecule.OAuth.Exchange.verify(
          Map.put(@config, :env, opts[:env]),
          code,
          verifier,
          redirect
        )
  end
end
