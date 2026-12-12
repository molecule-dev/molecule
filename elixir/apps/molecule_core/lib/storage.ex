defmodule Molecule.Uploads.S3 do
  @moduledoc "Signed bucket and object operations for S3-compatible stores."
  def put(opts, bucket, key, body, headers \\ []),
    do: request(opts, :put, bucket, key, body, headers)

  def get(opts, bucket, key), do: request(opts, :get, bucket, key, "", [])

  def range(opts, key, etag, first, last) do
    headers = [{"if-match", etag}, {"range", "bytes=#{first}-#{last}"}]

    with {:ok, response} <- perform(opts, :get, opts[:bucket], key, "", headers, "") do
      if response.status == 206 and byte_size(response.body) == last - first + 1,
        do: {:ok, response.body},
        else: {:error, :invalid_range}
    end
  end

  def delete(opts, bucket, key), do: request(opts, :delete, bucket, key, "", [])

  defp request(opts, method, bucket, key, body, headers) do
    with {:ok, resp} <- perform(opts, method, bucket, key, body, headers, "") do
      {:ok, resp.body}
    end
  end

  def head(opts, bucket, key), do: perform(opts, :head, bucket, key, "", [], "")

  def config(opts, bucket, subresource) when subresource in ["versioning", "object-lock"] do
    with {:ok, resp} <- perform(opts, :get, bucket, "", "", [], "?" <> subresource <> "=") do
      Saxy.SimpleForm.parse_string(resp.body)
    end
  end

  def multipart(opts, method, key, body, headers, query),
    do: perform(opts, method, opts[:bucket], key, body, headers, query)

  def object_url(opts, bucket, key) do
    unless is_binary(bucket) and Regex.match?(~r/\A[a-z0-9][a-z0-9.-]+\z/, bucket),
      do: raise(ArgumentError, "invalid bucket")

    parts = String.split(key, "/")
    if Enum.any?(parts, &(&1 in [".", ".."])), do: raise(ArgumentError, "invalid object key")
    base = Keyword.fetch!(opts, :url) |> String.trim_trailing("/")

    uri = URI.parse(base)
    host = uri.host

    virtual =
      opts[:force_path_style] == false and !String.contains?(bucket, ".") and
        host !=
          "localhost" and !match?({:ok, _}, :inet.parse_address(to_charlist(host)))

    root =
      if virtual,
        do: URI.to_string(%{uri | host: bucket <> "." <> host}),
        else: base <> "/" <> bucket

    root <>
      "/" <> Enum.map_join(parts, "/", &URI.encode(&1, fn char -> URI.char_unreserved?(char) end))
  end

  defp perform(opts, method, bucket, key, body, headers, query) do
    signature =
      Keyword.take(opts, [:access_key_id, :secret_access_key, :region, :token]) ++ [service: :s3]

    args =
      Molecule.Services.connection(
        method: method,
        url: object_url(opts, bucket, key) <> query,
        aws_sigv4: signature,
        headers: headers,
        body: body,
        raw: true,
        decode_body: false,
        redirect: false,
        retry: :transient,
        max_retries: (opts[:max_attempts] || 3) - 1,
        receive_timeout: opts[:socket_timeout_ms] || 60000
      )

    args =
      Keyword.update(
        args,
        :connect_options,
        [timeout: opts[:connection_timeout_ms] || 10000],
        &Keyword.put(&1, :timeout, opts[:connection_timeout_ms] || 10000)
      )

    case Req.request(Keyword.merge(args, Keyword.take(opts, [:plug]))) do
      {:ok, %{status: s} = resp} when s in 200..299 ->
        {:ok, resp}

      {:ok, %{status: 404, body: xml}} when query == "?object-lock=" ->
        if String.contains?(xml, "<Code>NoSuchBucket</Code>"),
          do: {:error, :missing_bucket},
          else: {:error, {:http, 404}}

      {:ok, %{status: s}} ->
        {:error, {:http, s}}

      {:error, _} ->
        {:error, :unavailable}
    end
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
