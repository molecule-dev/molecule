defmodule MoleculeWeb.Security do
  import Plug.Conn
  import Phoenix.Controller, only: [json: 2]
  alias Molecule.{Accounts, Session}

  def origin(conn, _) do
    origin = get_req_header(conn, "origin")

    own =
      URI.to_string(%URI{scheme: Atom.to_string(conn.scheme), host: conn.host, port: conn.port})

    allowed = [own, System.get_env("MOLECULE_APP_ORIGIN")]

    cond do
      origin == [] and get_req_header(conn, "sec-fetch-site") != ["cross-site"] ->
        conn

      length(origin) == 1 and hd(origin) in allowed ->
        conn
        |> put_resp_header("access-control-allow-origin", hd(origin))
        |> put_resp_header("access-control-allow-credentials", "true")
        |> put_resp_header("vary", "Origin")

      true ->
        deny(conn, 403)
    end
  end

  def secure?(conn),
    do: conn.scheme == :https or Application.get_env(:molecule_web, :secure_cookies, false)

  def cookie(conn), do: if(secure?(conn), do: "__Host-token", else: "token")
  def cookie_opts(conn), do: [http_only: true, secure: secure?(conn), same_site: "Lax", path: "/"]

  def cookies(conn, token) do
    %JOSE.JWT{fields: %{"deviceId" => id}} = JOSE.JWT.peek_payload(token)
    session = if secure?(conn), do: "__Host-sessionId", else: "sessionId"

    conn
    |> put_resp_cookie(session, id, [max_age: Session.lifetime()] ++ cookie_opts(conn))
    |> put_resp_cookie(
      cookie(conn),
      token,
      [max_age: Session.lifetime()] ++ cookie_opts(conn)
    )
    |> put_resp_cookie(
      "mol_auth",
      "1",
      Keyword.merge(cookie_opts(conn), http_only: false, max_age: Session.lifetime())
    )
  end

  def auth(conn, _) do
    conn = fetch_cookies(conn)

    header =
      case get_req_header(conn, "authorization") do
        ["Bearer " <> token] -> token
        ["Token " <> token] -> token
        _ -> nil
      end

    case Accounts.authenticate(header || conn.req_cookies[cookie(conn)]) do
      {:ok, user, device, iat} ->
        if conn.path_params["id"] && conn.path_params["id"] != user.id &&
             String.starts_with?(conn.request_path, "/api/users/") do
          deny(conn, 403)
        else
          age = System.system_time(:millisecond) - iat * 1000
          refresh = String.to_integer(System.get_env("JWT_REFRESH_TIME", "1800000"))

          conn =
            if is_nil(header) and conn.method == "GET" and refresh > 0 and age > refresh do
              cookies(conn, Session.issue(user.id, device.id))
            else
              conn
            end

          conn |> assign(:user, user) |> assign(:device, device) |> assign(:header_token, header)
        end

      :error ->
        deny(conn, 401)
    end
  end

  defp deny(conn, status) do
    conn
    |> put_status(status)
    |> json(%{error: "Unauthorized.", errorKey: "resource.error.unauthorized"})
    |> halt()
  end
end

defmodule MoleculeWeb.AccountController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.Accounts
  alias MoleculeWeb.Security

  plug(:auth_limit when action in [:register, :login])

  defp auth_limit(conn, _) do
    remaining = MoleculeWeb.Limits.take({:auth, conn.remote_ip}, 20)
    conn = put_resp_header(conn, "ratelimit-remaining", to_string(max(remaining, 0)))
    if remaining < 0, do: conn |> send_resp(429, "") |> halt(), else: conn
  end

  def register(conn, _), do: respond(conn, Accounts.register(conn.body_params), 201)
  def login(conn, _), do: respond(conn, Accounts.login(conn.body_params), 200)

  defp respond(conn, {:ok, {user, token}}, status) do
    conn
    |> Security.cookies(token)
    |> put_status(status)
    |> json(%{props: user, user: user, accessToken: token})
  end

  defp respond(conn, {:error, reason}, _), do: error(conn, reason)

  def me(conn, _) do
    user = Accounts.public(conn.assigns.user)
    body = %{props: user, user: user, twoFactorEnabled: false, hasPendingTwoFactor: false}
    token = conn.assigns.header_token
    json(conn, if(token, do: Map.put(body, :accessToken, token), else: body))
  end

  def update(conn, _) do
    case conn.body_params do
      %{"name" => name} when is_binary(name) ->
        json(conn, %{props: Accounts.update(conn.assigns.user, conn.body_params)})

      _ ->
        error(conn, {400, "noUpdatableFields"})
    end
  end

  def password(conn, _) do
    case Accounts.change_password(conn.assigns.user, conn.assigns.device, conn.body_params) do
      {:ok, _} -> json(conn, %{success: true})
      {:error, reason} -> error(conn, reason)
    end
  end

  def logout(conn, _) do
    Accounts.logout(conn.assigns.device)

    conn
    |> delete_resp_cookie(
      if(Security.secure?(conn), do: "__Host-sessionId", else: "sessionId"),
      Security.cookie_opts(conn)
    )
    |> delete_resp_cookie(Security.cookie(conn), Security.cookie_opts(conn))
    |> delete_resp_cookie("mol_auth", Keyword.put(Security.cookie_opts(conn), :http_only, false))
    |> json(%{success: true})
  end

  defp error(conn, {status, reason}) do
    key = "user.error." <> reason

    message =
      Molecule.Locales.messages!("user", "en")
      |> Map.fetch!(key)
      |> String.replace("{{min}}", "8")
      |> String.replace("{{max}}", "72")

    conn |> put_status(status) |> json(%{error: message, errorKey: key})
  end
end
