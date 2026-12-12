defmodule Molecule.HostedDocumentsTest do
  use ExUnit.Case

  for {kind, provider} <- [
        {"ai-speech", Molecule.AiSpeech.Hosted},
        {"ai-image-generation", Molecule.AiImageGeneration.Hosted},
        {"ocr", Molecule.Ocr.Hosted},
        {"screenshots", Molecule.Screenshots.Hosted},
        {"document-text", Molecule.DocumentText.Hosted}
      ] do
    test "published hosted #{kind} limits, inputs, HTTP payloads and service failures" do
      check(unquote(kind), unquote(provider))
    end
  end

  defp check(kind, mod) do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/hosted-documents.mjs", __DIR__), kind])

    ref = Jason.decode!(raw)
    assert Jason.decode!(Jason.encode!(mod.limits())) == ref["limits"]
    assert length(ref["rows"]) >= 14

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

      source =
        case row["source"] do
          %{"audioSize" => size} = m ->
            Map.put(m, "audio", :binary.copy(<<255>>, size))

          %{"size" => size} = m when is_integer(size) ->
            Map.put(m, "data", :binary.copy(<<255>>, size))

          m ->
            m
        end

      call = fn ->
        args =
          if kind in ~w(ai-speech ai-image-generation),
            do: [opts, source],
            else: [opts, source, row["options"]]

        value = apply(mod, row["op"] |> Macro.underscore() |> String.to_existing_atom(), args)

        case row["op"] do
          "capture" -> Base.encode16(value, case: :lower)
          "synthesize" -> Map.update!(value, "audio", &Base.encode16(&1, case: :lower))
          _ -> value
        end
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
