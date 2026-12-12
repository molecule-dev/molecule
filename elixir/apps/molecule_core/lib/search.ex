defmodule Molecule.Search do
  @moduledoc "Search index operations shared by hosted and local search providers."
  @callback create_index(keyword(), String.t()) :: :ok
  @callback delete_index(keyword(), String.t()) :: :ok
  @callback index(keyword(), String.t(), String.t(), map()) :: :ok
  @callback search(keyword(), String.t(), String.t()) :: map()
  def create_index(name), do: Molecule.Services.call("search", :create_index, [name])
  def delete_index(name), do: Molecule.Services.call("search", :delete_index, [name])

  def index(name, id, document),
    do: Molecule.Services.call("search", :index, [name, id, document])

  def search(name, query), do: Molecule.Services.call("search", :search, [name, query])

  def request(opts, path, args) do
    case Molecule.Services.request(
           opts,
           Keyword.merge(
             [base_url: Keyword.fetch!(opts, :url), url: path, headers: opts[:headers] || []],
             args
           )
         ) do
      {:ok, result} -> result
      {:error, reason} -> raise "Search operation failed: #{inspect(reason)}"
    end
  end

  def segment(name) when is_binary(name) and byte_size(name) in 1..255 do
    unless Regex.match?(~r/^[a-zA-Z0-9_-]+$/, name),
      do: raise(ArgumentError, "invalid index name")

    name
  end
end

defmodule Molecule.Search.Meilisearch do
  @behaviour Molecule.Search
  import Molecule.Search, only: [request: 3, segment: 1]
  @impl true
  def create_index(opts, name),
    do: submit(opts, "/indexes", method: :post, json: %{uid: segment(name), primaryKey: "id"})

  @impl true
  def index(opts, name, id, document),
    do:
      submit(opts, "/indexes/#{segment(name)}/documents",
        method: :post,
        json: [Map.put(document, "id", id)]
      )

  @impl true
  def delete_index(opts, name), do: submit(opts, "/indexes/#{segment(name)}", method: :delete)
  @impl true
  def search(opts, name, q) do
    response =
      request(opts, "/indexes/#{segment(name)}/search",
        method: :post,
        json: %{q: q, showRankingScore: true}
      )

    hits =
      for doc <- response["hits"] do
        %{
          id: to_string(doc["id"]),
          score: doc["_rankingScore"] || 0,
          document: Map.drop(doc, ["_rankingScore", "_formatted", "_matchesPosition"])
        }
      end

    %{hits: hits, total: response["estimatedTotalHits"] || length(hits)}
  end

  defp submit(opts, path, args) do
    %{"taskUid" => task} = request(opts, path, args)
    wait(opts, task, 150)
  end

  defp wait(_, _, 0), do: raise("Meilisearch task timed out")

  defp wait(opts, id, left) do
    case request(opts, "/tasks/#{id}", [])["status"] do
      "succeeded" ->
        :ok

      state when state in ["enqueued", "processing"] ->
        Process.sleep(100)
        wait(opts, id, left - 1)

      _ ->
        raise "Meilisearch task failed"
    end
  end
end

defmodule Molecule.Search.Typesense do
  @behaviour Molecule.Search
  import Molecule.Search, only: [request: 3, segment: 1]
  @impl true
  def create_index(opts, name) do
    request(opts, "/collections",
      method: :post,
      json: %{name: segment(name), fields: [%{name: ".*", type: "auto"}]}
    )

    :ok
  end

  @impl true
  def index(opts, name, id, document) do
    request(opts, "/collections/#{segment(name)}/documents",
      method: :post,
      params: [action: "upsert"],
      json: Map.put(document, "id", id)
    )

    :ok
  end

  @impl true
  def delete_index(opts, name) do
    request(opts, "/collections/#{segment(name)}", method: :delete)
    :ok
  end

  @impl true
  def search(opts, name, q) do
    response =
      request(opts, "/collections/#{segment(name)}/documents/search",
        params: [q: q, query_by: "*"]
      )

    hits =
      for hit <- response["hits"] do
        doc = hit["document"]
        %{id: to_string(doc["id"]), score: hit["text_match"] || 0, document: doc}
      end

    %{hits: hits, total: response["found"]}
  end
end
