defmodule Molecule.AI.DocumentExtraction do
  @moduledoc "Stream a structured extraction and report absent required values."
  alias Molecule.AI

  def extract_fields(p) do
    fields =
      Enum.map_join(p.fields, "\n", fn f ->
        required = if f[:required], do: " (REQUIRED)", else: ""
        "- \"#{f.name}\" (#{f.type})#{required}: #{f.description}"
      end)

    context = if p[:context] in [nil, ""], do: "", else: "Document context: #{p.context}\n\n"

    prompt =
      """
      You are extracting structured data from a document.

      #{context}Extract the following fields. Return null for fields you cannot find.

      Fields to extract:
      #{fields}

      Respond with ONLY a JSON object in this shape:
      {
        "data": { "<field_name>": <value or null>, ... },
        "confidence": { "<field_name>": 0.0-1.0, ... },
        "reasoning": "..."
      }

      Document text:
      """ <> p.text

    text = complete(prompt, p, 0)
    parse_json(text, %{"data" => %{}, "reasoning" => "AI returned malformed JSON"})
  end

  def parse_json(text, fallback, opts \\ []) do
    body =
      case Regex.run(~r/\x60{3}(?:json)?\s*([\s\S]*?)\x60{3}/i, text) do
        [_, part] -> part
        _ -> text
      end

    fragment =
      case :binary.match(body, ["{", "["]) do
        {pos, _} ->
          closing = if :binary.at(body, pos) == ?[, do: "]", else: "}"

          case List.last(:binary.matches(body, closing)) do
            {last, _} when last > pos -> binary_part(body, pos, last - pos + 1)
            _ -> body
          end

        _ ->
          body
      end

    case Jason.decode(fragment, opts) do
      {:ok, val} -> val
      _ -> fallback
    end
  end

  def missing_required_fields(result, fields),
    do: for(f <- fields, f[:required] && is_nil(result["data"][f.name]), do: f.name)

  def complete(prompt, p, temp) do
    params = %{
      model: p[:model],
      temperature: p[:temperature] || temp,
      messages: [%{role: "user", content: prompt}]
    }

    for %{type: "text", content: text} <- AI.chat(params), into: "", do: text
  end
end

defmodule Molecule.AI.RagQA do
  @moduledoc "Overlap-aware chunk indexing, retrieval and source-cited answers."
  alias Molecule.{AiEmbeddings, AiVectorStore, SemanticSearch}
  alias Molecule.Hosted.AI

  @prompt """
  You are a helpful assistant answering questions using ONLY the provided context.

  If the answer is not in the context, say "I don't know based on the provided sources."

  Cite source excerpts by their [number] in the answer when relevant.

  Context:
  {{CONTEXT}}

  Question: {{QUESTION}}

  Answer:\
  """
  def chunk_text(text, opts \\ %{}) do
    size = opts[:maxChars] || 1000
    overlap = opts[:overlap] || 200

    if not is_integer(size) or size < 1 or not is_integer(overlap) or overlap < 0,
      do: raise(ArgumentError, "Invalid chunk size or overlap")

    if AI.units(text) <= size do
      [text]
    else
      data = :unicode.characters_to_binary(text, :utf8, :utf16)
      split(data, 0, size, overlap, opts[:preferParagraphs] != false, [])
    end
  end

  defp split(data, start, size, overlap, para, acc) do
    len = div(byte_size(data), 2)
    stop = min(len, start + size)

    last =
      if stop < len do
        part = binary_part(data, start * 2, (min(stop + 2, len) - start) * 2)
        paragraph = if para, do: boundary(part, [<<10::16, 10::16>>]), else: -1
        sentence = boundary(part, for(c <- ~c".!?", do: <<c::16, 32::16>>))

        cond do
          paragraph > size / 2 -> start + paragraph
          sentence > size / 2 -> start + sentence + 1
          true -> stop
        end
      else
        stop
      end

    last =
      if low?(data, last) and last > start + 1,
        do: last - 1,
        else: if(low?(data, last), do: last + 1, else: last)

    chunk =
      binary_part(data, start * 2, (last - start) * 2)
      |> :unicode.characters_to_binary(:utf16, :utf8)
      |> String.trim()

    acc = if chunk == "", do: acc, else: [chunk | acc]
    next = max(start + 1, last - overlap)
    next = if low?(data, next), do: next + 1, else: next

    if last >= len or next >= len,
      do: Enum.reverse(acc),
      else: split(data, next, size, overlap, para, acc)
  end

  defp low?(data, i), do: i * 2 < byte_size(data) and :binary.at(data, i * 2) in 220..223

  defp boundary(part, patterns) do
    Enum.reduce(:binary.matches(part, patterns), -1, fn {at, _}, prev ->
      if rem(at, 2) == 0, do: div(at, 2), else: prev
    end)
  end

  def index_document(p) do
    {embedder, opts} = AiEmbeddings.provider!()
    {store, ref} = AiVectorStore.provider!()
    texts = chunk_text(p.text, p[:chunking] || %{})

    if texts == [] do
      []
    else
      embeddings = embedder.embed_documents(opts, texts)

      if length(texts) != length(embeddings),
        do: raise(ArgumentError, "Expected one vector per chunk")

      records =
        for {{text, vec}, i} <- Enum.with_index(Enum.zip(texts, embeddings)) do
          %{
            id: "#{p.documentId}::#{i}",
            content: text,
            embedding: vec,
            metadata:
              Map.merge(p[:metadata] || %{}, %{"document_id" => p.documentId, "chunk_index" => i})
          }
        end

      store.upsert(ref, %{collection: p.collection, records: records})
      Enum.map(records, & &1.id)
    end
  end

  def delete_document(p) do
    ids = for i <- 0..((p[:maxChunks] || 1000) - 1)//1, do: "#{p.documentId}::#{i}"
    SemanticSearch.remove_documents(%{collection: p.collection, ids: ids})
  end

  def retrieve(p) do
    opts = Map.take(p, [:query, :collection, :filter]) |> Map.put(:topK, p[:topK] || 5)

    for hit <- SemanticSearch.search(opts),
        do: Map.put(Map.delete(hit, :content), :text, hit[:content] || "")
  end

  def answer_question(p) do
    sources = retrieve(Map.put(p, :query, p.question))

    if sources == [] do
      %{answer: "I don't know based on the provided sources.", sources: []}
    else
      context =
        Enum.with_index(sources, 1)
        |> Enum.map_join("\n\n", fn {hit, i} -> "[#{i}] #{hit.text}" end)

      prompt =
        (p[:promptTemplate] || @prompt)
        |> String.replace("{{CONTEXT}}", context, global: false)
        |> String.replace("{{QUESTION}}", p.question, global: false)

      %{
        answer: Molecule.AI.DocumentExtraction.complete(prompt, p, 0.2),
        sources: sources,
        contextTokens: round(AI.units(context) / 4)
      }
    end
  end
end

defmodule Molecule.AiRag.LLM do
  @behaviour Molecule.AiRag
  alias Molecule.{AI, SemanticSearch}

  @ground "Answer the question using ONLY the provided context. Cite sources as [n]. If the context is insufficient, say so."
  @empty "The context is empty — no relevant documents were retrieved. Tell the user you do not have information on that rather than guessing."
  def name, do: "llm"
  @impl true
  def ingest(_, p), do: SemanticSearch.index_documents(p)
  @impl true
  def remove(_, p), do: SemanticSearch.remove_documents(p)
  @impl true
  def query(_, p) do
    opts = Map.take(p, [:collection, :query, :filter, :minScore]) |> Map.put(:topK, p[:topK] || 5)
    hits = SemanticSearch.search(opts)

    {mod, ref} =
      if p[:provider] in [nil, ""],
        do: AI.provider!(),
        else:
          AI.by_name(p.provider) ||
            raise(
              ArgumentError,
              "AI provider \"#{p.provider}\" is not bonded. Bond it before querying."
            )

    context =
      if hits == [],
        do: "(no relevant documents were found)",
        else:
          Enum.with_index(hits, 1)
          |> Enum.map_join("\n\n", fn {hit, i} -> "[#{i}] #{hit[:content]}" end)

    system =
      [@ground, if(hits == [], do: @empty), p[:system]]
      |> Enum.reject(&(&1 in [nil, ""]))
      |> Enum.join("\n\n")

    params = %{
      system: system,
      model: p[:model],
      stream: false,
      messages: [%{role: "user", content: "Context:\n#{context}\n\nQuestion: #{p.query}"}]
    }

    params = Map.merge(params, Map.take(p, [:signal]))

    Enum.reduce(mod.chat(ref, params), %{answer: "", sources: hits}, fn
      %{type: "text", content: text}, acc ->
        %{acc | answer: acc.answer <> text}

      %{type: type} = e, acc when type in ["usage", "done"] ->
        if e[:usage], do: Map.put(acc, :usage, e.usage), else: Map.delete(acc, :usage)

      %{type: "error"} = e, _ ->
        Molecule.Hosted.AI.fail(
          nil,
          e[:errorKey],
          "AI generation failed while producing a grounded answer"
        )

      _, acc ->
        acc
    end)
  end
end
