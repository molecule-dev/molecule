defmodule Molecule.LanguageLLMTest do
  use ExUnit.Case
  alias Molecule.{AI, Bond}
  alias Molecule.AiTranslation.LLM
  defp json(v), do: Jason.decode!(Jason.encode!(v))

  def chat(_, p) do
    send(self(), {:prompt, json(p)})
    [text | rest] = Process.get(:replies)
    Process.put(:replies, rest)

    if text == "error",
      do: [%{type: "error", message: "declined", errorKey: "ai.error.apiError"}],
      else: [
        %{type: "text", content: text},
        %{type: "done", usage: %{inputTokens: 9, outputTokens: 4}}
      ]
  end

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/language_llm.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  setup do
    old = Bond.get("ai")
    AI.set_provider("local", {__MODULE__, []})
    AI.set_provider({__MODULE__, []})

    on_exit(fn ->
      Bond.unbond("ai", "local")
      if old, do: Bond.bond("ai", old), else: Bond.unbond("ai")
    end)
  end

  defp compare(c, fun) do
    actual =
      try do
        json(fun.())
      rescue
        e in [ArgumentError, RuntimeError] -> %{"error" => e.message}
        e in Molecule.Hosted.Error -> %{"error" => e.message, "errorKey" => e.error_key}
      end

    assert actual == c["response"]

    for call <- c["calls"] do
      assert_received {:prompt, p}
      assert p == call
    end

    refute_received {:prompt, _}
  end

  test "published llm classification score ranking, usage, redaction and provider resolution", %{
    ref: r
  } do
    assert length(r["labels"]) == 8

    for c <- r["labels"] do
      Process.put(:replies, [c["raw"]])
      compare(c, fn -> Molecule.AiClassification.LLM.classify([], c["input"]) end)
    end
  end

  test "published llm translation prompts, protected token retries, batching and usage", %{ref: r} do
    pid =
      start_supervised!(
        {LLM, instructions: "Plain language.", temperature: 0, model: "fixture", batch_size: 3}
      )

    assert LLM.get_supported_languages(pid, nil) == r["languages"]
    assert length(r["texts"]) == 7

    for c <- r["texts"] do
      Process.put(:replies, c["data"])
      compare(c, fn -> LLM.translate(pid, c["input"]) end)

      assert LLM.get_usage(pid) == %{
               "characterCount" => c["count"],
               "characterLimit" => :infinity
             }
    end
  end
end
