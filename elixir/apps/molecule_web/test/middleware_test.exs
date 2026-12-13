defmodule MoleculeWeb.MiddlewareTest do
  use ExUnit.Case
  import Plug.Conn
  import Plug.Test
  alias MoleculeWeb.{Cors, BodyParser, CookieParser}

  setup_all do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/middleware.mjs", __DIR__)])
    %{ref: Jason.decode!(json)}
  end

  setup do
    on_exit(fn ->
      for type <- ~w(cors cookie-parser body-parser),
          suffix <- ["", ":factory", ":json-factory", ":upload-factory"],
          do: Molecule.Bond.unbond("middleware:" <> type <> suffix)
    end)
  end

  test "default CORS origins, requests and preflights match published Express headers", %{
    ref: ref
  } do
    assert Cors.capacitor_origins() == ref["capacitor"]
    assert length(ref["cases"]) == 70

    for c <- ref["cases"] do
      opts = Cors.defaults(c["env"])

      assert Enum.map(opts["origin"], fn x -> if is_binary(x), do: x, else: "local" end) ==
               c["origins"]

      conn =
        conn(c["method"], "/")
        |> put_req_header("origin", c["origin"])
        |> put_req_header("access-control-request-headers", "Content-Type, Authorization")
        |> Cors.apply_headers(opts)

      headers = Map.new(conn.resp_headers) |> Map.drop(["cache-control"])
      assert headers == c["headers"]
      assert conn.status == c["status"]
    end
  end

  test "Phoenix preflights precede parsing and cross-site writes still require an allowed origin" do
    allowed =
      conn("OPTIONS", "/api/users")
      |> put_req_header("origin", "capacitor://localhost")
      |> put_req_header("access-control-request-headers", "Content-Type")
      |> MoleculeWeb.Endpoint.call([])

    assert allowed.status == 204
    assert get_resp_header(allowed, "access-control-allow-headers") == ["Content-Type"]

    Cors.set(& &1)

    denied =
      conn("POST", "/api/users")
      |> put_req_header("origin", "https://outside.test")
      |> MoleculeWeb.Endpoint.call([])

    assert denied.status == 403
    assert get_resp_header(denied, "access-control-allow-origin") == []
  end

  test "CORS, JSON and cookie parser factories, lazy uploads and field selection match npm", %{
    ref: ref
  } do
    operations = [
      &Cors.get!/0,
      fn -> Cors.middleware(%{}) end,
      &BodyParser.get!/0,
      fn -> BodyParser.json() end,
      &CookieParser.get!/0,
      fn -> CookieParser.parser() end
    ]

    messages = for f <- operations, do: assert_raise(ArgumentError, f).message
    assert messages == ref["missing"]
    conn = conn("GET", "/")
    plug = fn args -> fn c -> assign(c, :called, args) end end

    values =
      Enum.flat_map(
        [
          {Cors, [%{"origin" => true}]},
          {BodyParser, [%{"strict" => false}]},
          {CookieParser, [["test", "previous"], %{}]}
        ],
        fn {module, args} ->
          default = plug.(["default"])
          module.set(default)

          factory =
            if module == CookieParser,
              do: fn a, b -> plug.([a, b]) end,
              else: fn a -> plug.([a]) end

          module.set_factory(factory)
          assert module.factory() == factory

          [
            module.has?(),
            module.get!() == default,
            module.run(conn).assigns.called,
            module.create(args).(conn).assigns.called
          ]
        end
      )

    parser = BodyParser.upload_parser(%{"field" => "files"})
    assert_raise ArgumentError, ref["refusal"], fn -> parser.(conn) end
    counter = :counters.new(1, [])

    BodyParser.set_upload_factory(fn opts ->
      :counters.add(counter, 1, 1)
      plug.([opts])
    end)

    assert values ++ [parser.(conn).assigns.called, parser.(conn).assigns.called] == ref["values"]
    assert :counters.get(counter, 1) == ref["created"]

    conn =
      conn
      |> BodyParser.put_uploads("images", [%{"id" => "one"}])
      |> BodyParser.put_uploads("texts", [%{"id" => "two"}])
      |> BodyParser.put_uploads("images", [%{"id" => "three"}])

    assert [
             BodyParser.uploads(conn),
             BodyParser.uploads(conn, "images"),
             BodyParser.uploads(conn, "missing")
           ] == ref["uploads"]

    assert BodyParser.limits() == ref["limits"]
  end
end
