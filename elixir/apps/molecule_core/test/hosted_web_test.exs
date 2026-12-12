defmodule Molecule.HostedWebTest do
  use ExUnit.Case

  for {kind, provider} <- [
        {"geolocation", Molecule.Geolocation.Hosted},
        {"web-search", Molecule.WebSearch.Hosted},
        {"web-content", Molecule.WebContent.Hosted}
      ] do
    test "published hosted #{kind} limits, inputs, HTTP payloads and service failures" do
      check(unquote(kind), unquote(provider))
    end
  end

  defp check(kind, mod) do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/hosted-web.mjs", __DIR__), kind])

    ref = Jason.decode!(raw)
    assert Jason.decode!(Jason.encode!(mod.limits())) == ref["limits"]
    assert length(ref["rows"]) >= 17

    for row <- ref["rows"] do
      plug = fn conn ->
        {:ok, body, conn} = Plug.Conn.read_body(conn)

        assert [
                 Plug.Conn.request_url(conn),
                 conn.method,
                 hd(Plug.Conn.get_req_header(conn, "authorization")),
                 Jason.decode!(body)
               ] == row["request"]

        send(self(), :called)
        Plug.Conn.send_resp(conn, row["status"], row["raw"])
      end

      opts = [api_key: row["key"], services_url: "https://example.test/services/", plug: plug]

      call = fn ->
        apply(mod, row["op"] |> Macro.underscore() |> String.to_existing_atom(), [
          opts | row["args"]
        ])
      end

      cond do
        row["error"] ->
          e = assert_raise Molecule.Hosted.Error, call
          assert [e.status, e.error_key, e.message] == row["error"]

        row["op"] == "distance" ->
          assert_in_delta call.(), row["value"], 1.0e-9

        true ->
          assert call.() == row["value"]
      end

      if row["request"], do: assert_received(:called), else: refute_received(:called)
    end
  end
end
