defmodule Molecule.GeminiTest do
  use ExUnit.Case
  alias Molecule.AiEmbeddings.Gemini
  alias Molecule.Ocr.LLM

  defp reference do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/gemini.mjs", __DIR__)])
    Jason.decode!(raw)
  end

  defp options(o),
    do: Enum.map(o, fn {k, v} -> {String.to_existing_atom(Macro.underscore(k)), v} end)

  test "published Gemini prefix policy, multimodal parts, validation, batching, retries and token totals" do
    rows = reference()["rows"]
    assert length(rows) == 43
    assert Gemini.modalities() == ~w(text image audio video)
    assert Gemini.embedding_task?("search")
    refute Gemini.embedding_task?("unknown")

    for row <- rows do
      id = make_ref()
      Process.put(id, row["calls"])

      plug = fn c ->
        [next | tail] = Process.get(id)
        Process.put(id, tail)
        assert c.method == next["method"]
        assert Plug.Conn.request_url(c) == next["url"]
        assert c.body_params == next["data"]

        assert Plug.Conn.get_req_header(c, "x-goog-api-key") ==
                 List.wrap(next["headers"]["x-goog-api-key"])

        c
        |> Plug.Conn.put_resp_header("retry-after", "0")
        |> Plug.Conn.send_resp(next["code"], next["raw"])
      end

      opts = [plug: plug] ++ options(row["options"])

      result =
        try do
          %{"value" => apply(Gemini, Molecule.Provider.function(row["op"]), [opts | row["args"]])}
        rescue
          e in ArgumentError ->
            %{"error" => %{"message" => e.message}}

          e in Gemini.Error ->
            %{
              "error" =>
                Map.reject(
                  %{"message" => e.message, "status" => e.status, "code" => e.code},
                  fn {_, v} -> is_nil(v) end
                )
            }
        end

      assert result == Map.take(row, ["value", "error"])
      assert Process.delete(id) == []
    end
  end

  def chat(chunks, input) do
    send(self(), {:request, Jason.decode!(Jason.encode!(input))})

    for v <- chunks,
        do: if(v, do: %{type: "text", content: v}, else: %{type: "error", errorKey: "error.ocr"})
  end

  test "published LLM OCR image encoding, bounded token budgets, language, fences and stream errors" do
    rows = reference()["recognition"]
    assert length(rows) == 5

    for row <- rows do
      opts = [ai: {__MODULE__, row["chunks"]}] ++ options(row["config"])
      input = %{"mimeType" => "image/png", "data" => :binary.copy(<<19>>, row["size"])}

      result =
        try do
          %{"value" => LLM.recognize(opts, input, row["options"])}
        rescue
          e in LLM.Error -> %{"error" => %{"message" => e.message, "key" => e.error_key}}
        end

      assert result == Map.take(row, ["value", "error"])
      assert_received {:request, params}
      assert params == row["input"]
    end
  end

  @tag :vendor
  test "read-only Google AI model discovery lists embedding support" do
    key = System.get_env("GOOGLE_AI_API_KEY") || System.fetch_env!("GEMINI_API_KEY")

    request = [
      url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
      headers: [{"x-goog-api-key", key}],
      retry: false,
      redirect: false,
      receive_timeout: 15000
    ]

    case Req.get(Molecule.Services.connection(request)) do
      {:ok, %{status: 200, body: %{"models" => models}}} ->
        assert Enum.any?(models, fn m ->
                 "embedContent" in (m["supportedGenerationMethods"] || [])
               end)

      {:ok, res} ->
        flunk("Model discovery returned HTTP #{res.status}")

      _ ->
        flunk("Google AI model discovery unavailable")
    end
  end
end
