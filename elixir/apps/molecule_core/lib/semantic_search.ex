defmodule Molecule.SemanticSearch do
  @moduledoc "Text indexing and retrieval through the embedding and vector store bonds."
  alias Molecule.{AiEmbeddings, AiVectorStore}
  def index_documents(%{documents: []}), do: %{indexed: 0, dimension: 0}

  def index_documents(%{collection: name, documents: docs} = params) do
    embedder = AiEmbeddings.provider!()
    store = AiVectorStore.provider!()
    texts = Enum.map(docs, & &1.text)

    vectors =
      case params[:model] do
        model when model in [nil, ""] -> invoke(embedder, :embed_documents, texts)
        model -> embedded(embedder, model, texts)
      end

    dimension = length(hd(vectors))
    {mod, opts} = store

    unless name in mod.list_collections(opts),
      do: mod.create_collection(opts, %{name: name, dimension: dimension, metric: "cosine"})

    records =
      Enum.zip_with(docs, vectors, fn doc, vec ->
        Map.merge(Map.take(doc, [:id, :metadata]), %{embedding: vec, content: doc.text})
      end)

    if length(records) != length(docs),
      do: raise(ArgumentError, "Expected one vector per document")

    mod.upsert(opts, %{collection: name, records: records})
    %{indexed: length(records), dimension: dimension}
  end

  def search(%{query: text} = params) do
    embedder = AiEmbeddings.provider!()
    store = AiVectorStore.provider!()

    vector =
      case params[:model] do
        model when model in [nil, ""] -> invoke(embedder, :embed_query, text)
        model -> hd(embedded(embedder, model, text))
      end

    query =
      Map.take(params, [:collection, :topK, :filter, :minScore]) |> Map.put(:embedding, vector)

    for result <- invoke(store, :query, query) do
      for key <- [:id, :metadata, :content],
          Map.has_key?(result.record, key) or Map.has_key?(result.record, to_string(key)),
          into: %{score: result.score},
          do: {key, Map.get(result.record, key, result.record[to_string(key)])}
    end
  end

  def remove_documents(params) do
    invoke(AiVectorStore.provider!(), :delete, Map.take(params, [:collection, :ids]))
    :ok
  end

  defp embedded(embedder, model, input) do
    result = invoke(embedder, :embed, %{model: model, input: input})
    result[:embeddings] || result["embeddings"]
  end

  defp invoke({mod, opts}, op, value), do: apply(mod, op, [opts, value])
end
