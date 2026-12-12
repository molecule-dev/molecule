defmodule Molecule.DecisionsTest do
  use ExUnit.Case, async: true
  alias Molecule.AiDecisions

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/decisions.mjs", __DIR__)])
    %{reference: Jason.decode!(raw)}
  end

  for module <- [
        AiDecisions.Kev,
        AiDecisions.Jeff,
        AiDecisions.Jev,
        AiDecisions.Laya,
        AiDecisions.LiquidD1,
        AiDecisions.InternDecision
      ] do
    @provider module
    test "published #{module.name()} wire protocol, confidence, limits and retries", %{
      reference: ref
    } do
      rows = Map.fetch!(ref, @provider.name())
      assert length(rows) >= 18
      assert hd(rows)["result"]["answers"]["pick"]["choice"] == "b"

      for row <- rows do
        owner = self()
        id = make_ref()
        counter = :counters.new(1, [])

        plug = fn conn ->
          :counters.add(counter, 1, 1)
          {:ok, body, conn} = Plug.Conn.read_body(conn)

          send(
            owner,
            {id,
             %{
               "url" => Plug.Conn.request_url(conn),
               "method" => conn.method,
               "authorization" => hd(Plug.Conn.get_req_header(conn, "authorization")),
               "project" => hd(Plug.Conn.get_req_header(conn, "x-project")),
               "body" => Jason.decode!(body)
             }}
          )

          if row["retry"] and :counters.get(counter, 1) == 1 do
            conn
            |> Plug.Conn.put_resp_header("retry-after", "0.001")
            |> Plug.Conn.send_resp(429, "")
          else
            Req.Test.json(Plug.Conn.put_status(conn, row["status"]), row["body"])
          end
        end

        opts = [
          base_url: "http://localhost:8888///",
          api_key: "fixture",
          headers: fn -> %{"x-project" => "local"} end,
          plug: plug
        ]

        run = fn -> @provider.decide(opts, row["input"]) end

        cond do
          row["code"] ->
            e = assert_raise AiDecisions.Error, row["error"], run
            assert e.status == row["code"]

          row["error"] ->
            assert_raise ArgumentError, row["error"], run

          true ->
            assert run.() == row["result"]
        end

        for call <- row["calls"] do
          assert_received {^id, actual}
          assert actual == call
        end

        refute_received {^id, _}
      end
    end
  end
end

defmodule Molecule.HostedDecisionsTest do
  use ExUnit.Case, async: true
  alias Molecule.Hosted

  test "published hosted decisions body, hints, limits and bearer policy" do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/hosted-decisions.mjs", __DIR__)])

    rows = Jason.decode!(raw)
    assert length(rows) == 12

    for row <- rows do
      id = make_ref()
      owner = self()

      plug = fn conn ->
        {:ok, body, conn} = Plug.Conn.read_body(conn)

        send(
          owner,
          {id,
           %{
             "url" => Plug.Conn.request_url(conn),
             "authorization" => hd(Plug.Conn.get_req_header(conn, "authorization")),
             "body" => Jason.decode!(body)
           }}
        )

        Plug.Conn.send_resp(conn, row["status"], row["text"])
      end

      run = fn ->
        Molecule.AiDecisions.Hosted.decide(
          [services_url: "http://localhost:8111/services//", api_key: row["key"], plug: plug],
          row["request"]
        )
      end

      if expected = row["error"] do
        err = assert_raise Hosted.Error, expected["message"], run
        assert err.status == expected["status"]
        assert err.error_key == expected["key"]
      else
        assert run.() == row["result"]
      end

      if call = row["call"] do
        assert_received {^id, ^call}
      else
        refute_received {^id, _}
      end
    end

    for url <-
          ~w(https://api.molecule.dev http://127.0.0.1 http://[::1] http://10.1.1.1 http://172.31.0.1 http://192.168.3.4 http://host.docker.internal),
        do: assert(Hosted.url(services_url: url) == url)

    for url <-
          ~w(http://example.com http://127.example.com http://172.32.0.1 bad ftp://localhost),
        do: assert_raise(ArgumentError, fn -> Hosted.url(services_url: url) end)
  end
end

defmodule Molecule.LLMDecisionsTest do
  use ExUnit.Case, async: true
  alias Molecule.AiDecisions.LLM

  def chat(text, params) do
    send(self(), {:params, Jason.decode!(Jason.encode!(params))})

    if text == "error" do
      [%{type: "error", message: "offline"}]
    else
      {a, b} = String.split_at(text, 5)

      [
        %{type: "text", content: a},
        %{type: "text", content: b},
        %{type: "done", usage: %{inputTokens: 3, outputTokens: 4}}
      ]
    end
  end

  test "published LLM decision prompts, normalization, extraction and stream events" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/llm-decisions.mjs", __DIR__)])
    rows = Jason.decode!(raw)
    assert length(rows) == 8

    for row <- rows do
      assert LLM.extract_json_object(row["text"]) == row["extracted"]

      run = fn ->
        LLM.decide(
          [ai_provider: {__MODULE__, row["text"]}, temperature: 0, model: "test"],
          row["request"]
        )
      end

      if row["error"],
        do: assert_raise(ArgumentError, row["error"], run),
        else: assert(run.() == row["result"])

      if params = row["params"],
        do: assert_received({:params, ^params}),
        else: refute_received({:params, _})
    end

    json = Jason.encode!(%{"a" => %{"x" => "\"}{"}})
    assert LLM.extract_json_object("before " <> json <> " after") == json
  end
end
