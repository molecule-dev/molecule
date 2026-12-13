defmodule Molecule.AITest do
  use ExUnit.Case
  alias Molecule.{AI, Bond}

  setup do
    on_exit(fn -> Bond.unbond_all("ai") end)
  end

  test "the Anthropic adapter maps a local Messages response to normalized events" do
    Req.Test.stub(:messages, fn conn ->
      assert conn.request_path == "/v1/messages"
      assert Plug.Conn.get_req_header(conn, "x-api-key") == ["fixture"]
      {:ok, body, conn} = Plug.Conn.read_body(conn)

      assert %{"max_tokens" => 12, "messages" => [%{"role" => "user", "content" => "sample"}]} =
               Jason.decode!(body)

      Req.Test.json(conn, %{
        "content" => [%{"type" => "text", "text" => "answer"}],
        "usage" => %{"input_tokens" => 2, "output_tokens" => 3}
      })
    end)

    Bond.bond("ai", "anthropic", {AI.Anthropic, [token: "fixture", plug: {Req.Test, :messages}]})

    assert events =
             [
               %{type: "text", content: "answer"},
               %{
                 type: "done",
                 usage: %{inputTokens: 2, outputTokens: 3},
                 provider: %{requestId: req_id}
               }
             ] =
             AI.chat("anthropic", %{maxTokens: 12, messages: [%{role: "user", content: "sample"}]})
             |> Enum.to_list()

    assert is_binary(req_id) and req_id != ""
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/anthropic.mjs", __DIR__)])
    normalized = Enum.map(events, &Map.delete(&1, :provider))
    assert Jason.decode!(Jason.encode!(normalized)) == Jason.decode!(json)
  end

  test "named compatible providers use a normalized usage envelope" do
    Req.Test.stub(:compatible, fn conn ->
      assert String.ends_with?(conn.request_path, "/chat/completions")
      assert Plug.Conn.get_req_header(conn, "authorization") == ["Bearer fixture"]

      {:ok, raw, conn} = Plug.Conn.read_body(conn)

      assert %{
               "messages" => [%{"role" => "system", "content" => "Cite sources"}],
               "model" => "fixture",
               "temperature" => 0
             } = Jason.decode!(raw)

      Req.Test.json(conn, %{
        "choices" => [%{"message" => %{"content" => "answer"}}],
        "usage" => %{"prompt_tokens" => 3, "completion_tokens" => 5}
      })
    end)

    for name <- AI.Compatible.providers() do
      Bond.bond(
        "ai",
        name,
        {AI.Compatible, [provider: name, token: "fixture", plug: {Req.Test, :compatible}]}
      )

      assert [
               %{type: "text", content: "answer"},
               %{type: "done", usage: %{inputTokens: 3, outputTokens: 5}}
             ] =
               AI.chat(name, %{
                 model: "fixture",
                 messages: [],
                 temperature: 0,
                 system: "Cite sources"
               })
               |> Enum.to_list()
    end
  end

  for name <- AI.Compatible.providers() do
    @name name
    @tag :vendor
    test "read-only model discovery for #{name}" do
      case AI.Compatible.list_models(@name) do
        {:ok, models} -> assert length(models) > 0 and Enum.all?(models, &is_binary/1)
        {:error, reason} -> flunk("#{@name}: #{inspect(reason)}")
      end
    end
  end
end
