defmodule Molecule.Uploads.S3 do
  @moduledoc "Path-style S3 storage with signed uploads, downloads and deletion."
  def put(opts, bucket, key, body), do: request(opts, :put, bucket, key, body)
  def get(opts, bucket, key), do: request(opts, :get, bucket, key, "")
  def delete(opts, bucket, key), do: request(opts, :delete, bucket, key, "")

  defp request(opts, method, bucket, key, body) do
    unless Regex.match?(~r/^[a-z0-9][a-z0-9.-]+$/, bucket),
      do: raise(ArgumentError, "invalid bucket")

    parts = String.split(key, "/")
    if Enum.any?(parts, &(&1 in [".", ".."])), do: raise(ArgumentError, "invalid object key")

    path =
      "/" <>
        bucket <>
        "/" <>
        Enum.map_join(parts, "/", &URI.encode(&1, fn char -> URI.char_unreserved?(char) end))

    signature =
      Keyword.take(opts, [:access_key_id, :secret_access_key, :region, :token]) ++ [service: :s3]

    Molecule.Services.request(opts,
      method: method,
      url: Keyword.fetch!(opts, :url) <> path,
      aws_sigv4: signature,
      body: body,
      decode_body: false
    )
  end
end

defmodule Molecule.Vector.Chroma do
  @moduledoc "Chroma v2 collection and nearest-neighbor operations."
  def create(opts, name) do
    {:ok, %{"id" => id}} = request(opts, "", method: :post, json: %{name: name})
    id
  end

  def upsert(opts, id, key, vector),
    do:
      request(opts, "/#{Molecule.Search.Common.segment(id)}/upsert",
        method: :post,
        json: %{ids: [key], embeddings: [vector]}
      )

  def nearest(opts, id, vector, n) do
    {:ok, %{"ids" => [ids], "distances" => [distances]}} =
      request(opts, "/#{Molecule.Search.Common.segment(id)}/query",
        method: :post,
        json: %{query_embeddings: [vector], n_results: n, include: ["distances"]}
      )

    Enum.zip(ids, distances)
  end

  @behaviour Molecule.AiVectorStore
  @spaces %{"cosine" => "cosine", "euclidean" => "l2", "inner_product" => "ip"}
  def name, do: "chroma"
  defp input(params), do: Jason.decode!(Jason.encode!(params))
  defp prefix(opts), do: Keyword.get(opts, :collection_prefix, "mol_")
  defp path(opts, name), do: "/" <> Molecule.Search.Common.segment(prefix(opts) <> name)

  defp call(opts, path, args) do
    case request(opts, path, args) do
      {:ok, data} -> data
      {:error, reason} -> raise "Chroma operation failed: #{inspect(reason)}"
    end
  end

  @impl true
  def create_collection(opts, params) do
    p = input(params)
    metric = p["metric"] || opts[:default_metric] || "cosine"

    meta = %{
      "_mol_dimension" => p["dimension"],
      "_mol_metric" => metric,
      "hnsw:space" => Map.fetch!(@spaces, metric)
    }

    call(opts, "", method: :post, json: %{name: prefix(opts) <> p["name"], metadata: meta})
    :ok
  end

  @impl true
  def delete_collection(opts, name) do
    call(opts, path(opts, name), method: :delete)
    :ok
  end

  @impl true
  def list_collections(opts) do
    names =
      for %{"name" => name} <- call(opts, "", method: :get),
          String.starts_with?(name, prefix(opts)),
          do: String.replace_prefix(name, prefix(opts), "")

    Enum.sort(names)
  end

  defp collection(opts, p), do: call(opts, path(opts, p["collection"]), method: :get)

  defp post(opts, c, op, payload),
    do:
      call(opts, "/" <> Molecule.Search.Common.segment(c["id"]) <> "/" <> op,
        method: :post,
        json: payload
      )

  defp metadata(r) do
    meta =
      for {k, v} <- r["metadata"] || %{},
          is_binary(v) or is_number(v) or is_boolean(v),
          into: %{},
          do: {k, v}

    if Map.has_key?(r, "content"), do: Map.put(meta, "_content", r["content"]), else: meta
  end

  @impl true
  def upsert(opts, params) do
    %{"records" => rows} = p = input(params)

    if rows != [] do
      post(opts, collection(opts, p), "upsert", %{
        ids: Enum.map(rows, & &1["id"]),
        embeddings: Enum.map(rows, & &1["embedding"]),
        metadatas: Enum.map(rows, &metadata/1)
      })
    end

    :ok
  end

  defp record({id, vector, metadata}) do
    {content, meta} = Map.pop(metadata || %{}, "_content")
    row = %{id: id, embedding: vector || []}
    row = if map_size(meta) > 0, do: Map.put(row, :metadata, meta), else: row
    if content, do: Map.put(row, :content, content), else: row
  end

  @impl true
  def fetch(opts, params) do
    p = input(params)

    if p["ids"] == [] do
      []
    else
      data =
        post(opts, collection(opts, p), "get", %{
          ids: p["ids"],
          include: ["embeddings", "metadatas"]
        })

      Enum.map(Enum.zip([data["ids"], data["embeddings"], data["metadatas"]]), &record/1)
    end
  end

  @impl true
  def delete(opts, params) when is_map(params) do
    p = input(params)
    if p["ids"] != [], do: post(opts, collection(opts, p), "delete", %{ids: p["ids"]})
    :ok
  end

  def delete(opts, name) when is_binary(name),
    do: request(opts, "/" <> Molecule.Search.Common.segment(name), method: :delete)

  defp score("cosine", d), do: 1 - d
  defp score("euclidean", d), do: 1 / (1 + d)
  defp score("inner_product", d), do: -d
  @impl true
  def query(opts, params) do
    p = input(params)
    c = collection(opts, p)
    metric = get_in(c, ["metadata", "_mol_metric"]) || opts[:default_metric] || "cosine"

    payload = %{
      query_embeddings: [p["embedding"]],
      n_results: p["topK"] || 10,
      include: ["embeddings", "metadatas", "distances"]
    }

    filters =
      for f <- p["filter"] || [], do: %{f["field"] => %{("$" <> f["operator"]) => f["value"]}}

    payload =
      case filters do
        [] -> payload
        [one] -> Map.put(payload, :where, one)
        many -> Map.put(payload, :where, %{"$and" => many})
      end

    data = post(opts, c, "query", payload)
    cols = for k <- ~w(ids embeddings metadatas distances), do: hd(data[k])

    for {id, v, m, d} <- Enum.zip(cols),
        is_number(d),
        s = score(metric, d),
        is_nil(p["minScore"]) or s >= p["minScore"],
        do: %{record: record({id, v, m}), score: s}
  end

  defp request(opts, path, args) do
    scheme = if opts[:ssl], do: "https", else: "http"
    base = opts[:url] || "#{scheme}://#{opts[:host] || "localhost"}:#{opts[:port] || 8000}"
    tenant = Molecule.Search.Common.segment(opts[:tenant] || "default_tenant")
    db = Molecule.Search.Common.segment(opts[:database] || "default_database")
    url = base <> "/api/v2/tenants/#{tenant}/databases/#{db}/collections" <> path
    key = opts[:api_key] || if(!opts[:url], do: System.get_env("CHROMA_API_KEY"))
    headers = if key in [nil, ""], do: [], else: [{"authorization", "Bearer " <> key}]
    Molecule.Services.request(opts, [url: url, headers: headers] ++ args)
  end
end
