defmodule Molecule.OpenAIServicesTest do
  use ExUnit.Case

  for {kind, provider} <- [
        {"embeddings", Molecule.AiEmbeddings.OpenAI},
        {"moderation", Molecule.Moderation.OpenAI}
      ] do
    test "published OpenAI #{kind} request shaping, result validation, ordering and refusal handling" do
      check(unquote(kind), unquote(provider))
    end
  end

  defp check(kind, mod) do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/openai-services.mjs", __DIR__), kind])

    rows = Jason.decode!(raw)
    assert length(rows) >= 18

    for row <- rows do
      id = make_ref()
      Process.put(id, row["requests"])

      plug = fn conn ->
        [next | rest] = Process.get(id)
        Process.put(id, rest)
        {:ok, body, conn} = Plug.Conn.read_body(conn)

        assert [
                 Plug.Conn.request_url(conn),
                 conn.method,
                 List.first(Plug.Conn.get_req_header(conn, "authorization")),
                 Jason.decode!(body)
               ] == next["request"]

        conn
        |> Plug.Conn.put_resp_header("retry-after", "0")
        |> Plug.Conn.send_resp(next["status"], next["raw"])
      end

      config = row["config"]

      opts = [
        api_key: config["apiKey"] || "fixture",
        base_url: config["baseUrl"] || "https://example.test",
        max_batch_size: config["maxBatchSize"] || 2,
        model: config["model"],
        plug: plug
      ]

      args =
        if row["op"] == "checkImage",
          do: [:binary.copy(<<255>>, hd(row["args"])) | tl(row["args"])],
          else: row["args"]

      call = fn ->
        apply(mod, row["op"] |> Macro.underscore() |> String.to_existing_atom(), [opts | args])
      end

      if row["error"] do
        e = assert_raise Molecule.OpenAI.Services.Error, call
        assert [e.status, e.message] == row["error"]
      else
        assert call.() == row["value"]
      end

      assert Process.delete(id) == []
    end
  end
end
