defmodule Molecule.BraveTest do
  use ExUnit.Case
  alias Molecule.WebSearch.Brave

  test "published Brave query encoding, limits, defaults, web results and errors" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/brave.mjs", __DIR__)])
    rows = Jason.decode!(raw)
    assert length(rows) == 11

    for row <- rows do
      plug = fn conn ->
        assert [
                 Plug.Conn.request_url(conn),
                 hd(Plug.Conn.get_req_header(conn, "accept")),
                 hd(Plug.Conn.get_req_header(conn, "x-subscription-token"))
               ] == row["request"]

        send(self(), :called)
        Plug.Conn.send_resp(conn, row["status"], row["raw"])
      end

      opts = [api_key: row["key"], count: 9, country: "us", search_lang: "en", plug: plug]
      call = fn -> Brave.search(opts, row["query"], row["options"]) end

      if row["error"] do
        e = assert_raise Brave.Error, call
        assert [e.status, e.message] == row["error"]
      else
        assert call.() == row["value"]
      end

      if row["request"], do: assert_received(:called), else: refute_received(:called)
    end
  end

  @tag :vendor
  test "live Brave returns a public Elixir documentation link" do
    result = Brave.search([], "site:elixir-lang.org Elixir", %{"count" => 3})

    assert Enum.any?(result["results"], fn r ->
             URI.parse(r["url"]).host in ["elixir-lang.org", "www.elixir-lang.org"]
           end)
  end
end
