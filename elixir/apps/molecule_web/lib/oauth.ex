defmodule MoleculeWeb.OAuthController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.{OAuth, Bond}
  alias MoleculeWeb.Security
  plug(:limit when action in [:login, :authorize])

  defp limit(conn, _),
    do: Molecule.RateLimit.call(conn, key_prefix: "oauth:", max: 60, window_ms: 900_000)

  defp name(conn, key), do: if(Security.secure?(conn), do: "__Host-" <> key, else: key)

  defp put(conn, key, value),
    do:
      put_resp_cookie(conn, name(conn, key), value, [max_age: 300] ++ Security.cookie_opts(conn))

  defp take(conn, key) do
    value = conn.req_cookies[name(conn, key)]
    conn = delete_resp_cookie(conn, name(conn, key), Security.cookie_opts(conn))
    {value, if(Security.secure?(conn), do: delete_resp_cookie(conn, key, path: "/"), else: conn)}
  end

  defp safe("/" <> rest = path) do
    if String.starts_with?(rest, "/") or String.contains?(path, "\\"), do: "", else: path
  end

  defp safe(_), do: ""

  defp redirect_uri(path) do
    case System.get_env("APP_ORIGIN") || System.get_env("MOLECULE_APP_ORIGIN") do
      origin when origin in [nil, ""] -> nil
      origin -> origin <> safe(path)
    end
  end

  defp b64(data), do: Base.url_encode64(data, padding: false)

  def authorize(conn, %{"provider" => key}) do
    with {mod, _} <- Bond.get("oauth", key),
         true <- Code.ensure_loaded?(mod) and function_exported?(mod, :get_authorize_url, 2) do
      state = Base.encode16(:crypto.strong_rand_bytes(32), case: :lower)
      verifier = b64(:crypto.strong_rand_bytes(32))
      redirect = safe(conn.query_params["redirect_to"])

      conn =
        conn
        |> put("oauth_state", state)
        |> put("oauth_verifier", verifier)
        |> put("oauth_redirect", URI.encode(redirect, &URI.char_unreserved?/1))

      params = %{
        "state" => state,
        "redirectUri" => redirect_uri(redirect),
        "codeChallenge" => b64(:crypto.hash(:sha256, verifier)),
        "codeChallengeMethod" => "S256"
      }

      case OAuth.get_authorize_url(key, params) do
        nil -> error(conn, 503, "oauthServerNotConfigured", key)
        url -> conn |> put_resp_header("location", url) |> send_resp(302, "")
      end
    else
      _ -> error(conn, 404, "oauthServerNotConfigured", key)
    end
  end

  def login(conn, _) do
    case conn.body_params do
      %{"code" => code, "server" => server} = body
      when is_binary(code) and code != "" and is_binary(server) and server != "" ->
        if System.get_env("OAUTH_REQUIRE_STATE") == "false" do
          exchange(conn, body)
        else
          {state, conn} = take(conn, "oauth_state")

          if is_binary(state) and state != "" and is_binary(body["state"]) and
               Plug.Crypto.secure_compare(state, body["state"]),
             do: exchange(conn, body),
             else: error(conn, 403, "oauthStateMismatch")
        end

      _ ->
        error(conn, 400, "badRequest")
    end
  end

  defp exchange(conn, body) do
    {proof, conn} = take(conn, "oauth_verifier")

    if Bond.bonded?("oauth", body["server"]) do
      {redirect, conn} = take(conn, "oauth_redirect")
      decoded_redirect = if is_binary(redirect), do: URI.decode(redirect), else: nil
      verify(conn, body, proof || body["codeVerifier"], redirect_uri(decoded_redirect))
    else
      error(conn, 400, "oauthServerNotConfigured", body["server"])
    end
  end

  defp verify(conn, body, proof, uri) do
    case OAuth.verify(body["server"], body["code"], proof, uri) do
      %{oauthId: id, oauthServer: server} = profile
      when is_binary(id) and id != "" and is_binary(server) and server != "" ->
        case Molecule.Accounts.OAuth.login(profile, body["deviceName"]) do
          {:ok, {user, token}} -> conn |> Security.cookies(token) |> json(%{props: user})
          {:error, {status, reason}} -> error(conn, status, reason)
        end

      _ ->
        error(conn, 403, "oauthVerificationFailed")
    end
  rescue
    _ -> error(conn, 500, "oauthLoginFailed")
  end

  defp error(conn, status, reason, server \\ "") do
    key = "user.error." <> reason

    message =
      Molecule.Locales.messages!("user", "en")
      |> Map.fetch!(key)
      |> String.replace("{{server}}", server)

    body = %{error: message, errorKey: key}

    conn
    |> put_status(status)
    |> json(
      if reason == "twoFactorRequiresPassword",
        do: Map.put(body, :twoFactorRequired, true),
        else: body
    )
  end
end
