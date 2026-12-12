defmodule MoleculeWeb.Middleware do
  @moduledoc "Late-bound Plug handlers and factories for the HTTP pipeline."
  defmacro __using__(opts) do
    name = Keyword.fetch!(opts, :name)
    label = Keyword.fetch!(opts, :label)
    factory = Keyword.get(opts, :factory, "factory")
    factory_label = Keyword.get(opts, :factory_label, label)

    quote do
      alias Molecule.Bond
      @key "middleware:" <> unquote(name)
      @factory @key <> ":" <> unquote(factory)
      @install " Install a " <>
                 unquote(label) <>
                 " bond (e.g., @molecule/api-middleware-" <> unquote(name) <> "-express)."
      def set(plug), do: Bond.bond(@key, plug)
      def has?, do: Bond.bonded?(@key)

      def get!,
        do:
          Bond.get(@key) ||
            raise(
              ArgumentError,
              "No " <> unquote(label) <> " implementation has been bonded." <> @install
            )

      def set_factory(factory), do: Bond.bond(@factory, factory)
      def factory, do: Bond.get(@factory)

      def create(args) do
        builder =
          factory() ||
            raise ArgumentError,
                  "No " <> unquote(factory_label) <> " factory has been bonded." <> @install

        apply(builder, args)
      end

      def run(conn), do: get!().(conn)
    end
  end
end

defmodule MoleculeWeb.CookieParser do
  use MoleculeWeb.Middleware, name: "cookie-parser", label: "cookie parser"
  def parser(secret \\ nil, options \\ nil), do: create([secret, options])
end

defmodule MoleculeWeb.BodyParser do
  use MoleculeWeb.Middleware,
    name: "body-parser",
    label: "body parser",
    factory: "json-factory",
    factory_label: "JSON parser"

  @uploads "middleware:body-parser:upload-factory"
  def json(options \\ nil), do: create([options])

  def limits,
    do: %{"maxFileBytes" => 10 * 1024 * 1024, "maxFields" => 20, "maxFieldBytes" => 64 * 1024}

  def set_upload_factory(factory), do: Molecule.Bond.bond(@uploads, factory)
  def upload_factory, do: Molecule.Bond.get(@uploads)

  def upload_parser(opts) do
    id = make_ref()

    fn conn ->
      case Agent.get(MoleculeWeb.UploadParsers, &Map.get(&1, id)) do
        nil ->
          factory =
            upload_factory() ||
              raise ArgumentError,
                    "No upload parser factory has been bonded. Install a body parser bond (e.g., @molecule/api-middleware-body-parser-express) and call setUploadParserFactory()."

          parser = factory.(opts)

          chosen =
            Agent.get_and_update(MoleculeWeb.UploadParsers, fn state ->
              {Map.get(state, id, parser), Map.put_new(state, id, parser)}
            end)

          chosen.(conn)

        parser ->
          parser.(conn)
      end
    end
  end

  def put_uploads(conn, field, files) do
    entries = List.keystore(conn.private[:uploads] || [], field, 0, {field, files})
    Plug.Conn.put_private(conn, :uploads, entries)
  end

  def uploads(conn, field \\ nil) do
    entries = conn.private[:uploads] || []

    if field,
      do: elem(List.keyfind(entries, field, 0, {field, []}), 1),
      else: Enum.flat_map(entries, &elem(&1, 1))
  end
end

defmodule MoleculeWeb.Cors do
  use MoleculeWeb.Middleware, name: "cors", label: "CORS"
  import Plug.Conn
  @capacitor ~w(capacitor://localhost https://localhost capacitor-electron://-)
  @local ~r/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/
  def capacitor_origins, do: @capacitor
  def middleware(options), do: create([options])

  def defaults(env) do
    local = if env["NODE_ENV"] in ["development", "test"], do: [@local], else: []

    android =
      if env["CAPACITOR_ANDROID"] in ["true", "1"] do
        raw = String.trim(env["CAPACITOR_ANDROID_HOSTNAME"] || "")
        ["https://" <> if(Regex.match?(~r/^[a-z0-9.-]+$/i, raw), do: raw, else: "localhost")]
      else
        []
      end

    urls =
      for k <- ~w(APP_ORIGIN SITE_ORIGIN CORS_ORIGIN APP_URL),
          part <- String.split(env[k] || "", ","),
          url = String.trim(part),
          url != "",
          do: canonical(url)

    scheme =
      if env["APP_URL_SCHEME"] in [nil, ""], do: [], else: [env["APP_URL_SCHEME"] <> "://-"]

    origins =
      Enum.uniq(
        ["capacitor://localhost", "capacitor-electron://-"] ++ local ++ android ++ urls ++ scheme
      )

    %{
      "origin" => origins,
      "credentials" => true,
      "exposedHeaders" => "authorization, set-authorization"
    }
  end

  defp canonical(url) do
    case URI.new(url) do
      {:ok, %URI{scheme: scheme, host: host, port: port}}
      when scheme in ["http", "https"] and is_binary(host) and host != "" ->
        URI.to_string(%URI{scheme: scheme, host: String.downcase(host), port: port})

      _ ->
        url
    end
  end

  def allowed?(list, origin) when is_list(list), do: Enum.any?(list, &allowed?(&1, origin))
  def allowed?(%Regex{} = regex, origin) when is_binary(origin), do: Regex.match?(regex, origin)
  def allowed?(test, origin) when is_function(test, 1), do: test.(origin)
  def allowed?(entry, origin), do: entry == true or (is_binary(entry) and entry == origin)
  defp header(conn, _, v) when v in [nil, false, "", []], do: conn
  defp header(conn, k, list) when is_list(list), do: header(conn, k, Enum.join(list, ","))
  defp header(conn, k, v), do: put_resp_header(conn, k, to_string(v))

  defp vary(conn, key) do
    entries = get_resp_header(conn, "vary") |> Enum.flat_map(&String.split(&1, ", "))
    header(conn, "vary", Enum.uniq(entries ++ [key]) |> Enum.join(", "))
  end

  def factory(opts), do: fn conn -> apply_headers(conn, opts) end

  def apply_headers(conn, opts) do
    origin = List.first(get_req_header(conn, "origin"))
    rule = Map.get(opts, "origin", "*")

    if !rule or (is_function(rule, 1) and not rule.(origin)) do
      conn
    else
      value =
        cond do
          is_binary(rule) -> rule
          is_function(rule, 1) or allowed?(rule, origin) -> origin
          true -> nil
        end

      conn = if rule == "*", do: conn, else: vary(conn, "Origin")

      conn =
        conn
        |> header("access-control-allow-origin", value)
        |> header("access-control-allow-credentials", opts["credentials"] == true)
        |> header("access-control-expose-headers", opts["exposedHeaders"])

      if conn.method == "OPTIONS", do: preflight(conn, opts), else: conn
    end
  end

  defp preflight(conn, opts) do
    conn = if opts["allowedHeaders"], do: conn, else: vary(conn, "Access-Control-Request-Headers")

    headers =
      opts["allowedHeaders"] || List.first(get_req_header(conn, "access-control-request-headers"))

    conn =
      conn
      |> header(
        "access-control-allow-methods",
        opts["methods"] || "GET,HEAD,PUT,PATCH,POST,DELETE"
      )
      |> header("access-control-allow-headers", headers)
      |> header("access-control-max-age", opts["maxAge"])

    if opts["preflightContinue"],
      do: conn,
      else:
        conn
        |> header("content-length", "0")
        |> send_resp(opts["optionsSuccessStatus"] || 204, "")
        |> halt()
  end
end
