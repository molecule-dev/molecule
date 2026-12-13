defmodule Molecule.AI.PipelinesTest do
  use ExUnit.Case
  alias Molecule.{AI, AiEmbeddings, AiVectorStore, Bond}
  alias Molecule.AI.{DocumentExtraction, RagQA}
  alias Molecule.AiRag.LLM
  alias Molecule.Vector.Memory
  defp json(v), do: Jason.decode!(Jason.encode!(v))
  defp vec(text), do: if(String.contains?(text, "two"), do: [0, 1], else: [1, 0])
  def embed_query(_, text), do: vec(text)
  def embed_documents(_, texts), do: Enum.map(texts, &vec/1)
  def embed(_, input), do: %{"embeddings" => embed_documents(nil, List.wrap(input.input))}

  def chat(_, p) do
    send(self(), {:prompt, json(p)})

    case Process.get(:reply, "See [1].") do
      "failure" ->
        [%{type: "error", errorKey: "ai.error.apiError"}]

      text ->
        {first, last} = String.split_at(text, 3)

        [
          %{type: "thinking", content: "skip"},
          %{type: "text", content: first},
          %{type: "text", content: last},
          %{type: "done", usage: %{inputTokens: 13, outputTokens: 7}}
        ]
    end
  end

  setup_all do
    Code.ensure_loaded!(DocumentExtraction)
    Code.ensure_loaded!(RagQA)
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/pipelines.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  setup do
    keys = ["ai", "ai-vector-store", "ai-embeddings"]
    prior = for key <- keys, do: {key, Bond.get(key)}

    on_exit(fn ->
      Bond.unbond("ai", "demo")
      for {key, old} <- prior, do: if(old, do: Bond.bond(key, old), else: Bond.unbond(key))
    end)

    AI.set_provider("demo", {__MODULE__, []})
    AI.set_provider({__MODULE__, []})
    AiEmbeddings.set_provider({__MODULE__, []})
    pid = start_supervised!(Memory)
    AiVectorStore.set_provider({Memory, pid})
    %{pid: pid}
  end

  test "published document extraction prompt, text deltas, required fields and malformed JSON", %{
    ref: r
  } do
    p = Jason.decode!(Jason.encode!(r["params"]), keys: :atoms!)
    assert length(r["cases"]) == 6

    for c <- r["cases"] do
      Process.put(:reply, c["reply"])
      result = DocumentExtraction.extract_fields(p)
      assert result == c["result"]

      if is_map(result),
        do: assert(DocumentExtraction.missing_required_fields(result, p.fields) == c["missing"])

      assert_received {:prompt, prompt}
      assert prompt == c["prompt"]
    end
  end

  test "published rag qa chunk boundaries, overlapping indexing, retrieval and citations", %{
    ref: r,
    pid: pid
  } do
    assert length(r["chunks"]) == 24

    for c <- r["chunks"] do
      opts = Jason.decode!(Jason.encode!(c["opts"]), keys: :atoms!)
      assert RagQA.chunk_text(c["text"], opts) == c["expected"]
    end

    Memory.create_collection(pid, %{name: "articles", dimension: 2, metric: "cosine"})

    doc = %{
      collection: "articles",
      documentId: "doc",
      text: "one part. Next two. End.",
      metadata: %{"tag" => "demo"},
      chunking: %{maxChars: 11, overlap: 0}
    }

    assert RagQA.index_document(doc) == r["ids"]
    p = %{collection: "articles", question: "two", model: "fixture"}
    a = RagQA.answer_question(p)

    b =
      RagQA.answer_question(
        Map.merge(p, %{topK: 1, promptTemplate: "{{QUESTION}} <> {{CONTEXT}}"})
      )

    :ok = RagQA.delete_document(doc)
    assert json([a, b, RagQA.answer_question(p)]) == r["answers"]
    for prompt <- r["prompts"], do: assert_received({:prompt, ^prompt})
    refute_received {:prompt, _}
  end

  test "published rag llm ingest, grounded answers, empty context, usage and errors", %{ref: r} do
    input = %{
      collection: "articles",
      query: "two",
      model: "fixture",
      system: "Brief.",
      provider: "demo"
    }

    docs = [%{id: "one", text: "one"}, %{id: "two", text: "two"}]
    assert json(LLM.ingest([], Map.put(input, :documents, docs))) == r["ingested"]
    assert json(LLM.query([], input)) == r["found"]
    assert :ok = LLM.remove([], Map.put(input, :ids, ["one", "two"]))
    assert json(LLM.query([], input)) == r["empty"]
    Process.put(:reply, "failure")
    [[msg, key], [missing, nil]] = r["errors"]
    error = assert_raise Molecule.Hosted.Error, msg, fn -> LLM.query([], input) end
    assert error.error_key == key
    assert_raise ArgumentError, missing, fn -> LLM.query([], %{input | provider: "missing"}) end
    for prompt <- r["calls"], do: assert_received({:prompt, ^prompt})
    refute_received {:prompt, _}
  end
end
