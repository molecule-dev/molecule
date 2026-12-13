defmodule MoleculeWeb.HonoTest do
  use ExUnit.Case, async: true
  import Plug.Test
  import Plug.Conn
  alias MoleculeWeb.{Hono, CookieParser}

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/hono.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  test "published Hono CORS credentials, origin reflection, allowed headers and preflight continuation",
       %{ref: ref} do
    assert length(ref["corsRows"]) == 42

    for row <- ref["corsRows"] do
      plug = Hono.cors(row["opts"])

      c =
        conn(row["method"], "/")
        |> put_req_header("origin", row["origin"])
        |> put_req_header("access-control-request-headers", "X-Custom")
        |> plug.()

      assert Map.delete(Map.new(c.resp_headers), "cache-control") == row["headers"]
      assert c.status == row["status"]
      assert !c.halted == row["next"]
    end

    assert length(ref["errors"]) == 6

    for %{"opts" => o, "error" => e} <- ref["errors"],
        do: assert_raise(ArgumentError, e, fn -> Hono.cors(o) end)
  end

  test "published Hono WebCrypto cookie serialization, rotation, duplicate names, malformed signatures and JSON",
       %{ref: ref} do
    assert length(ref["wire"]) == 14

    for row <- ref["wire"] do
      assert CookieParser.Wire.serialize_cookie(
               "session",
               row["value"],
               row["opts"],
               row["key"],
               1_700_000_000_000
             ) == row["line"]
    end

    assert length(ref["cookies"]) == 14

    for row <- ref["cookies"] do
      plug = Hono.cookies(row["keys"])
      c = conn(:get, "/") |> put_req_header("cookie", row["header"]) |> plug.()
      assert c.req_cookies == row["parsed"]
      assert c.private.signed_cookies == row["signed"]
      assert plug.(c) == c
    end

    for %{"key" => key, "error" => e} <- ref["errors"],
        do: assert_raise(ArgumentError, e, fn -> Hono.cookies(key) end)

    assert_raise ArgumentError, fn ->
      CookieParser.Wire.serialize_cookie("session", "v", %{"path" => "/\r\nX: bad"})
    end
  end

  test "published Hono body parser JSON types, strict limits, raw body, BOM, forms and field counts",
       %{ref: ref} do
    assert length(ref["bodyRows"]) == 17

    for row <- ref["bodyRows"] do
      plug = Hono.body(row["opts"])
      c = conn(:post, "/", row["raw"]) |> put_req_header("content-type", row["type"]) |> plug.()
      assert c.private[:parser_error] == row["error"]
      assert c.private[:raw_body] == row["rawBody"]

      cond do
        row["error"] ->
          assert c.status == 400

        row["status"] ->
          assert c.status == row["status"]
          assert Jason.decode!(c.resp_body) == row["sent"]

        true ->
          assert c.body_params ==
                   if(is_map(row["body"]), do: row["body"], else: %{"_json" => row["body"]})
      end
    end
  end
end
