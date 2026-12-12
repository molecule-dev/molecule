defmodule MoleculeWeb.Security do
  import Plug.Conn
  import Phoenix.Controller, only: [json: 2]
  alias Molecule.{Accounts, Session}

  def origin(conn, _) do
    origin = get_req_header(conn, "origin")

    own =
      URI.to_string(%URI{scheme: Atom.to_string(conn.scheme), host: conn.host, port: conn.port})

    alias MoleculeWeb.Cors

    env =
      Map.new(
        ~w(NODE_ENV CAPACITOR_ANDROID CAPACITOR_ANDROID_HOSTNAME APP_ORIGIN SITE_ORIGIN CORS_ORIGIN APP_URL APP_URL_SCHEME),
        &{&1, System.get_env(&1)}
      )

    options = Cors.defaults(env)
    allowed = [own, System.get_env("MOLECULE_APP_ORIGIN") | options["origin"]]
    options = Map.put(options, "origin", allowed)

    cond do
      origin == [] and get_req_header(conn, "sec-fetch-site") == ["cross-site"] -> deny(conn, 403)
      length(origin) > 1 -> deny(conn, 403)
      origin != [] and not Cors.allowed?(allowed, hd(origin)) -> deny(conn, 403)
      Cors.has?() -> Cors.run(conn)
      true -> Cors.apply_headers(conn, options)
    end
  end

  def parse(conn, _opts) do
    alias MoleculeWeb.{CookieParser, BodyParser}

    conn =
      if CookieParser.has?(),
        do: CookieParser.run(conn),
        else: CookieParser.Signed.factory().(conn)

    cond do
      conn.halted -> conn
      BodyParser.has?() -> BodyParser.run(conn)
      true -> MoleculeWeb.RequestBody.parse(conn)
    end
  end

  def secure?(conn),
    do: conn.scheme == :https or Application.get_env(:molecule_web, :secure_cookies, false)

  def cookie(conn), do: if(secure?(conn), do: "__Host-token", else: "token")

  def cookie_opts(conn) do
    cross_site? = System.get_env("MOL_CROSS_SITE_COOKIES") == "1"

    if cross_site? do
      [http_only: true, secure: true, same_site: "None", path: "/", extra: "Partitioned"]
    else
      [http_only: true, secure: secure?(conn), same_site: "Lax", path: "/"]
    end
  end

  def auth_scheme do
    case System.get_env("AUTH_SCHEME") do
      s when is_binary(s) and s != "" -> s
      _ -> "Bearer"
    end
  end

  def cookies(conn, token, opts \\ []) do
    %JOSE.JWT{fields: %{"deviceId" => id}} = JOSE.JWT.peek_payload(token)
    session = if secure?(conn), do: "__Host-sessionId", else: "sessionId"

    conn =
      if Keyword.get(opts, :include_header, true) do
        put_resp_header(conn, "authorization", "#{auth_scheme()} #{token}")
      else
        conn
      end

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

  def viewer(%{assigns: %{user: user}}), do: user.id

  def viewer(conn) do
    conn = fetch_cookies(conn)

    token = header_token(conn) || conn.req_cookies[cookie(conn)]

    case Accounts.authenticate(token) do
      {:ok, user, _, _} -> user.id
      _ -> nil
    end
  end

  defp header_token(conn) do
    scheme = auth_scheme()

    case get_req_header(conn, "authorization") do
      [val] when is_binary(val) ->
        cond do
          String.starts_with?(val, scheme <> " ") -> String.replace_prefix(val, scheme <> " ", "")
          String.starts_with?(val, "Bearer ") -> String.replace_prefix(val, "Bearer ", "")
          String.starts_with?(val, "Token ") -> String.replace_prefix(val, "Token ", "")
          true -> nil
        end

      _ ->
        nil
    end
  end

  def auth(conn, opts) do
    conn = fetch_cookies(conn)
    header = header_token(conn)

    case Accounts.authenticate_claims(header || conn.req_cookies[cookie(conn)]) do
      {:ok, user, device, claims} ->
        iat = claims["iat"]

        conn =
          if conn.path_params["id"] == "me" and
               String.starts_with?(conn.request_path, "/api/users/") do
            %{
              conn
              | path_params: Map.put(conn.path_params, "id", user.id),
                params: Map.put(conn.params, "id", user.id)
            }
          else
            conn
          end

        if conn.path_params["id"] && conn.path_params["id"] != user.id &&
             String.starts_with?(conn.request_path, "/api/users/") do
          deny(conn, 403)
        else
          age = System.system_time(:millisecond) - iat * 1000
          refresh = String.to_integer(System.get_env("JWT_REFRESH_TIME", "1800000"))

          conn =
            if is_nil(header) and conn.method == "GET" and refresh > 0 and age > refresh do
              cookies(conn, Session.issue(user.id, device.id), include_header: false)
            else
              conn
            end

          conn
          |> assign(:session_claims, Map.take(claims, ~w(isAdmin role roles permissions)))
          |> assign(:user, user)
          |> assign(:device, device)
          |> assign(:header_token, header)
        end

      :error ->
        if opts[:notification] do
          conn |> put_status(401) |> json(%{error: "Unauthorized"}) |> halt()
        else
          deny(conn, 401)
        end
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

  plug(:auth_limit when action in [:register, :login, :forgot, :reset, :password])

  defp auth_limit(conn, _) do
    Molecule.RateLimit.call(conn, key_prefix: "auth:", max: 60, window_ms: 900_000)
  end

  def forgot(conn, _), do: recovery(conn, Accounts.Recovery.request(conn.body_params["email"]))

  def reset(conn, _),
    do:
      recovery(
        conn,
        Accounts.Recovery.reset(conn.body_params["token"], conn.body_params["password"])
      )

  defp recovery(conn, {:ok, result}), do: json(conn, result)
  defp recovery(conn, {:error, reason}), do: error(conn, reason)

  def register(conn, _), do: respond(conn, Accounts.register(conn.body_params), 201)
  def login(conn, _), do: respond(conn, Accounts.login(conn.body_params), 200)

  defp respond(conn, {:ok, {user, token}}, status) do
    conn
    |> Security.cookies(token)
    |> put_status(status)
    |> json(%{props: user, user: user, accessToken: token})
  end

  defp respond(conn, :challenge, _),
    do: conn |> put_status(206) |> json(%{twoFactorRequired: true})

  defp respond(conn, {:error, reason}, _), do: error(conn, reason)

  def me(conn, _) do
    user = Accounts.public(conn.assigns.user)
    body = Map.merge(%{props: user, user: user}, Accounts.Factors.status(conn.assigns.user))
    token = conn.assigns.header_token
    json(conn, if(token, do: Map.put(body, :accessToken, token), else: body))
  end

  def read(conn, _) do
    user = conn.assigns.user
    json(conn, Map.put(Accounts.Factors.status(user), :props, Accounts.public(user)))
  end

  def factor(conn, _) do
    user = conn.assigns.user

    if Molecule.TwoFactor.has_provider?() do
      conn =
        Molecule.RateLimit.call(conn,
          key_prefix: "factor:",
          key: user.id,
          max: 10,
          window_ms: 60_000
        )

      if conn.halted do
        conn
      else
        case Accounts.Factors.change(user, conn.body_params) do
          {:ok, body} -> json(conn, body)
          {:error, reason} -> error(conn, reason)
        end
      end
    else
      send_resp(conn, 404, "")
    end
  end

  def delete(conn, _) do
    case Accounts.delete(conn.assigns.user) do
      {:ok, props} -> json(conn, %{props: props})
      {:error, reason} -> error(conn, reason)
    end
  end

  def update(conn, _) do
    if Accounts.has_updatable_fields?(conn.body_params) do
      case Accounts.update(conn.assigns.user, conn.body_params) do
        {:ok, props} -> json(conn, %{props: props})
        {:error, reason} -> error(conn, reason)
      end
    else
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

    conn =
      conn
      |> delete_resp_header("authorization")
      |> delete_resp_cookie(
        if(Security.secure?(conn), do: "__Host-sessionId", else: "sessionId"),
        Security.cookie_opts(conn)
      )
      |> delete_resp_cookie(Security.cookie(conn), Security.cookie_opts(conn))
      |> delete_resp_cookie(
        "mol_auth",
        Keyword.put(Security.cookie_opts(conn), :http_only, false)
      )

    conn =
      if Security.secure?(conn) do
        conn
        |> delete_resp_cookie("token", path: "/")
        |> delete_resp_cookie("sessionId", path: "/")
      else
        conn
      end

    json(conn, %{success: true})
  end

  defp error(conn, {status, reason}), do: error(conn, {status, reason, %{}})

  defp error(conn, {status, reason, params}) do
    key = "user.error." <> reason

    message =
      Molecule.Locales.messages!("user", "en")
      |> Map.fetch!(key)
      |> String.replace("{{min}}", "8")
      |> String.replace("{{max}}", params["max"] || "1024")

    message =
      Enum.reduce(params, message, fn {name, value}, acc ->
        String.replace(acc, "{{" <> name <> "}}", value)
      end)

    conn |> put_status(status) |> json(%{error: message, errorKey: key})
  end
end
