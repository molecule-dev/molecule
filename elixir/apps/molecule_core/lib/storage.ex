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

  def delete(opts, name),
    do: request(opts, "/" <> Molecule.Search.Common.segment(name), method: :delete)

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

  defp request(opts, path, args) do
    url =
      Keyword.fetch!(opts, :url) <>
        "/api/v2/tenants/default_tenant/databases/default_database/collections" <> path

    Molecule.Services.request(opts, [url: url] ++ args)
  end
end
