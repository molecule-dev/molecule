defmodule Molecule.HostedAITest do
  use ExUnit.Case
  alias Molecule.Hosted.Error

  for {kind, provider} <- [
        {"embeddings", Molecule.AiEmbeddings.Hosted},
        {"summarization", Molecule.AiSummarization.Hosted}
      ] do
    test "published hosted #{kind} request validation, responses, retry hints and error redaction" do
      check(unquote(kind), unquote(provider))
    end
  end

  test "hosted responses enforce the success and error byte limits before decoding" do
    for {status, size} <- [{200, 8_388_609}, {429, 8193}] do
      plug = fn conn ->
        Plug.Conn.send_resp(
          conn,
          status,
          Jason.encode!(%{summary: String.duplicate("a", size), code: "broker.error.rateLimited"})
        )
      end

      error =
        assert_raise Error, fn ->
          Molecule.AiSummarization.Hosted.summarize([api_key: "fixture", plug: plug], %{
            "text" => "hello"
          })
        end

      assert error.status == if(status == 200, do: 502, else: 429)
      assert is_nil(error.error_key)
    end
  end

  test "Retry-After dates are parsed on a pruned release code path" do
    assert Molecule.Hosted.AI.retry("Wed, 18 May 2022 14:25:17 GMT") == 0
    assert Molecule.Hosted.AI.retry("Wed, 18 May 2050 14:25:17 GMT") > 0
    assert is_nil(Molecule.Hosted.AI.retry("bad"))
  end

  defp check(kind, mod) do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/hosted-ai.mjs", __DIR__), kind])

    ref = Jason.decode!(raw)
    assert Jason.decode!(Jason.encode!(mod.limits())) == ref["limits"]
    assert length(ref["rows"]) >= 27

    for row <- ref["rows"] do
      id = make_ref()
      Process.put(id, row["requests"])

      plug = fn conn ->
        [next | rest] = Process.get(id)
        Process.put(id, rest)
        {:ok, body, conn} = Plug.Conn.read_body(conn)

        assert [
                 Plug.Conn.request_url(conn),
                 conn.method,
                 hd(Plug.Conn.get_req_header(conn, "authorization")),
                 Jason.decode!(body)
               ] == next["request"]

        conn
        |> Plug.Conn.put_resp_header("retry-after", "1.2")
        |> Plug.Conn.send_resp(next["status"], next["raw"])
      end

      opts = [
        api_key: row["options"]["apiKey"] || "fixture",
        services_url: row["options"]["servicesUrl"] || "https://example.test/v1/",
        plug: plug
      ]

      call = fn ->
        apply(mod, row["method"] |> Macro.underscore() |> String.to_existing_atom(), [
          opts,
          row["input"]
        ])
      end

      case row["error"] do
        nil ->
          assert call.() == row["value"]

        [nil, nil, message, nil] ->
          assert_raise ArgumentError, message, call

        error ->
          e = assert_raise Error, call
          assert [e.status, e.error_key, e.message, e.retry_after_seconds] == error
      end

      assert Process.delete(id) == []
    end
  end
end
