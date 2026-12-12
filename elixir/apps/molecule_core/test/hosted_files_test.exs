defmodule Molecule.HostedFilesTest do
  use ExUnit.Case

  defp decode(%{"bytes" => n}, _), do: :binary.copy(<<255>>, n)
  defp decode(%{"chars" => n}, _), do: String.duplicate("x", n)
  defp decode(%{"doc" => true}, doc), do: Base.decode64!(doc)
  defp decode(v, doc) when is_list(v), do: Enum.map(v, &decode(&1, doc))
  defp decode(v, _), do: v

  for {kind, provider} <- [{"pdf", Molecule.Pdf.Hosted}, {"image", Molecule.Image.Hosted}] do
    test "published hosted #{kind} limits, inputs, HTTP payloads and service failures" do
      check(unquote(kind), unquote(provider))
    end
  end

  defp check(kind, mod) do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/hosted-files.mjs", __DIR__), kind])

    ref = Jason.decode!(raw)
    assert Jason.decode!(Jason.encode!(mod.limits())) == ref["limits"]
    assert length(ref["rows"]) >= 24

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
        args = decode(row["args"], ref["document"])

        value =
          apply(mod, row["op"] |> Macro.underscore() |> String.to_existing_atom(), [opts | args])

        if is_binary(value), do: Base.encode16(value, case: :lower), else: value
      end

      cond do
        row["error"] ->
          e = assert_raise Molecule.Hosted.Error, call
          assert [e.status, e.error_key, e.message] == row["error"]

        true ->
          assert call.() == row["value"]
      end

      if row["request"], do: assert_received(:called), else: refute_received(:called)
    end
  end
end
