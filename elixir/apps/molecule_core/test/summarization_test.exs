defmodule Molecule.AiSummarization.LLMTest do
  use ExUnit.Case
  alias Molecule.{AI, Bond}
  alias Molecule.AiSummarization.{LLM, FileCache}
  defp json(v), do: Jason.decode!(Jason.encode!(v))

  def chat(_, p) do
    send(self(), {:chat, json(p)})
    [reply | rest] = Process.get(:replies)
    Process.put(:replies, rest)

    if reply == "error",
      do: [%{type: "error", message: "declined"}],
      else: [
        %{type: "text", content: reply},
        %{type: "done", usage: %{inputTokens: 7, outputTokens: 4}}
      ]
  end

  @tag :tmp_dir
  test "published summarization prompts, word caps, retries, usage, candidate selection and persisted cache",
       %{tmp_dir: tmp} do
    path = Path.join(tmp, "npm.json")

    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/summarization.mjs", __DIR__), path])

    r = Jason.decode!(raw)
    prev = Bond.get("ai")

    on_exit(fn ->
      Bond.unbond("ai", "named")
      if prev, do: Bond.bond("ai", prev), else: Bond.unbond("ai")
    end)

    AI.set_provider("named", {__MODULE__, []})
    AI.set_provider({__MODULE__, []})
    assert length(r["helpers"]) == 8

    for h <- r["helpers"] do
      clean = LLM.clean_summary(h["raw"])
      assert clean == h["clean"]
      assert LLM.count_words(clean) == h["words"]
      assert LLM.first_sentences(clean, 2) == h["two"]
      assert LLM.meets_cap(clean, 5) == h["cap"]
    end

    assert length(r["cases"]) == 10

    for row <- r["cases"] do
      Process.put(:replies, row["replies"])

      result =
        try do
          json(LLM.summarize([], row["input"]))
        rescue
          e in [ArgumentError, RuntimeError] -> %{"error" => e.message}
        end

      assert result == row["result"]

      for call <- row["calls"] do
        assert_received {:chat, params}
        assert params == call
      end

      refute_received {:chat, _}
    end

    cache = r["cache"]
    p = cache["p"]
    pid = start_supervised!({FileCache, file: path})
    assert FileCache.entries(pid) == cache["entries"]

    assert FileCache.summarize_cached(pid, %{p | "text" => "Hello world!"}, {LLM, []}) ==
             cache["second"]

    copy = Path.join(tmp, "nested/local.json")
    local = start_supervised!({FileCache, file: copy}, id: :local)
    Process.put(:replies, ["Cached phrase."])
    assert json(FileCache.summarize_cached(local, p, {LLM, []})) == cache["first"]
    assert :ok = FileCache.save(local)
    assert Jason.decode!(File.read!(copy)) == Jason.decode!(File.read!(path))
    Process.put(:replies, ["Too many words."])

    refute FileCache.summarize_cached(
             local,
             %{"text" => "another", "maxWords" => 1, "attempts" => 1},
             {LLM, []}
           )["withinCap"]

    assert FileCache.entries(local) == cache["entries"]
  end
end
