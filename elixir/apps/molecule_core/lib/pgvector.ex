defmodule Molecule.Vector.Pgvector.Collections do
  @moduledoc "Share collection tables and HNSW metric indexes with the pgvector npm bond."
  @behaviour Molecule.AiVectorStore
  @metrics %{
    "cosine" => {"<=>", "vector_cosine_ops"},
    "inner_product" => {"<#>", "vector_ip_ops"},
    "euclidean" => {"<->", "vector_l2_ops"}
  }
  @ops %{"eq" => "=", "ne" => "!=", "lt" => "<", "lte" => "<=", "gt" => ">", "gte" => ">="}
  def name, do: "pgvector"
  defp input(p), do: Jason.decode!(Jason.encode!(p))
  defp sanitize(s), do: String.replace(s, ~r/[^a-zA-Z0-9_]/, "_")

  defp identifier(s) do
    unless byte_size(s) in 1..63 and s == sanitize(s),
      do: raise(ArgumentError, "Invalid PostgreSQL identifier")

    ~s("#{s}")
  end

  defp table(opts, name), do: opts.schema <> "." <> identifier(opts.prefix <> sanitize(name))

  def new(repo, opts \\ []) do
    config = %{
      repo: repo,
      schema: identifier(opts[:schema] || "public"),
      prefix: opts[:table_prefix] || "mol_vectors_",
      metric: opts[:default_metric] || "cosine"
    }

    registry = table(config, "collections")
    repo.query!("CREATE EXTENSION IF NOT EXISTS vector")

    repo.query!(
      "CREATE TABLE IF NOT EXISTS #{registry} (name TEXT PRIMARY KEY,dimension INTEGER NOT NULL,metric TEXT NOT NULL DEFAULT 'cosine',created_at TIMESTAMPTZ NOT NULL DEFAULT now())"
    )

    Map.put(config, :registry, registry)
  end

  def clamp_top_k(v) when is_binary(v) do
    case Float.parse(String.trim(v)) do
      {x, ""} -> clamp_top_k(x)
      _ -> 10
    end
  end

  def clamp_top_k(true), do: 1
  def clamp_top_k(n) when is_number(n) and n >= 1, do: min(10000, floor(n))
  def clamp_top_k(_), do: 10

  defp meta(o, name) do
    case o.repo.query!("SELECT dimension,metric FROM #{o.registry} WHERE name=$1", [name]).rows do
      [row] -> row
      [] -> nil
    end
  end

  defp required(o, name),
    do: meta(o, name) || raise(ArgumentError, "Collection \"#{name}\" does not exist")

  defp transaction(o, fun) do
    {:ok, _} = o.repo.transaction(fun)
    :ok
  end

  @impl true
  def create_collection(o, params) do
    %{"name" => name, "dimension" => d} = p = input(params)
    unless is_integer(d) and d > 0, do: raise(ArgumentError, "Invalid vector dimension")

    case meta(o, name) do
      [^d, _] ->
        :ok

      [existing, _] ->
        raise ArgumentError,
              "Collection \"#{name}\" already exists with dimension #{existing}, not #{d}"

      nil ->
        metric = p["metric"] || o.metric
        {_, op} = Map.fetch!(@metrics, metric)
        table = table(o, name)

        transaction(o, fn ->
          o.repo.query!("INSERT INTO #{o.registry} (name,dimension,metric) VALUES ($1,$2,$3)", [
            name,
            d,
            metric
          ])

          o.repo.query!(
            "CREATE TABLE #{table} (id TEXT PRIMARY KEY, embedding vector(#{d}) NOT NULL,metadata JSONB,content TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now())"
          )

          o.repo.query!("CREATE INDEX ON #{table} USING hnsw (embedding #{op})")
          o.repo.query!("CREATE INDEX ON #{table} USING gin (metadata jsonb_path_ops)")
        end)
    end
  end

  @impl true
  def delete_collection(o, name) do
    transaction(o, fn ->
      if o.repo.query!("DELETE FROM #{o.registry} WHERE name=$1", [name]).num_rows == 1 do
        o.repo.query!("DROP TABLE IF EXISTS #{table(o, name)}")
      end
    end)
  end

  @impl true
  def list_collections(o),
    do: o.repo.query!("SELECT name FROM #{o.registry} ORDER BY name").rows |> List.flatten()

  @impl true
  def upsert(o, params) do
    %{"collection" => name, "records" => rows} = input(params)

    if rows != [] do
      required(o, name)

      transaction(o, fn ->
        for r <- rows do
          o.repo.query!(
            "INSERT INTO #{table(o, name)} (id,embedding,metadata,content) VALUES ($1,$2::text::vector,$3,$4) ON CONFLICT(id) DO UPDATE SET embedding=EXCLUDED.embedding,metadata=EXCLUDED.metadata,content=EXCLUDED.content,updated_at=now()",
            [r["id"], Jason.encode!(r["embedding"]), r["metadata"], r["content"]]
          )
        end
      end)
    end

    :ok
  end

  defp record([id, embedding, meta, content]),
    do:
      Map.reject(
        %{id: id, embedding: Jason.decode!(embedding), metadata: meta, content: content},
        fn {_, v} -> is_nil(v) end
      )

  @impl true
  def fetch(o, params) do
    %{"collection" => name, "ids" => ids} = input(params)

    if ids == [] do
      []
    else
      required(o, name)

      o.repo.query!(
        "SELECT id,embedding::text,metadata,content FROM #{table(o, name)} WHERE id=ANY($1::text[])",
        [ids]
      ).rows
      |> Enum.map(&record/1)
    end
  end

  @impl true
  def delete(o, params) do
    %{"collection" => name, "ids" => ids} = input(params)

    if ids != [] do
      required(o, name)
      o.repo.query!("DELETE FROM #{table(o, name)} WHERE id=ANY($1::text[])", [ids])
    end

    :ok
  end

  defp condition({%{"field" => field, "operator" => op, "value" => v}, i}) do
    path = "metadata->>'#{sanitize(field)}'"

    cond do
      op == "in" ->
        {"#{path}=ANY($#{i}::text[])", Enum.map(v, &to_string/1)}

      op in ["eq", "ne"] ->
        {"#{path} #{@ops[op]} $#{i}", to_string(v)}

      is_map_key(@ops, op) ->
        {"(#{path})::numeric #{@ops[op]} $#{i}::text::numeric", to_string(v)}

      true ->
        raise ArgumentError, "Unsupported filter operator: \"#{op}\""
    end
  end

  defp score("cosine", d), do: 1 - d
  defp score("euclidean", d), do: 1 / (1 + d)
  defp score("inner_product", d), do: -d
  @impl true
  def query(o, params) do
    %{"collection" => name, "embedding" => v} = p = input(params)
    [_, metric] = required(o, name)
    {op, _} = Map.fetch!(@metrics, metric)

    {clauses, args} =
      Enum.with_index(p["filter"] || [], 2) |> Enum.map(&condition/1) |> Enum.unzip()

    where = if clauses == [], do: "", else: "WHERE " <> Enum.join(clauses, " AND ")

    rows =
      o.repo.query!(
        "SELECT id,embedding::text,metadata,content,embedding #{op} $1::text::vector AS distance FROM #{table(o, name)} #{where} ORDER BY distance LIMIT #{clamp_top_k(p["topK"])}",
        [Jason.encode!(v) | args]
      ).rows

    for [id, embedding, meta, content, d] <- rows,
        s = score(metric, d || 0),
        is_nil(p["minScore"]) or s >= p["minScore"],
        do: %{record: record([id, embedding, meta, content]), score: s}
  end
end

defmodule Molecule.Vector.Pgvector.Repo do
  use Ecto.Repo, otp_app: :molecule_core, adapter: Ecto.Adapters.Postgres
end

defmodule Molecule.Vector.Pgvector.Pool do
  @moduledoc "Provide an independent Postgres pool even when the primary database is SQLite or MySQL."
  use Agent
  alias Molecule.Vector.Pgvector.{Collections, Repo}
  @behaviour Molecule.AiVectorStore
  def name, do: "pgvector"

  def start_link(opts) do
    Agent.start_link(
      fn ->
        {:ok, pool} =
          Repo.start_link(
            url: Keyword.fetch!(opts, :url),
            pool_size: opts[:pool_size] || 5,
            log: false,
            name: nil
          )

        Repo.put_dynamic_repo(pool)
        {pool, Collections.new(Repo, opts)}
      end,
      Keyword.take(opts, [:name])
    )
  end

  defp with_repo(pid, fun) do
    {pool, config} = Agent.get(pid, & &1)
    previous = Repo.put_dynamic_repo(pool)

    try do
      fun.(config)
    after
      Repo.put_dynamic_repo(previous)
    end
  end

  @impl true
  def list_collections(pid), do: with_repo(pid, &Collections.list_collections/1)

  for op <- [:create_collection, :delete_collection, :upsert, :fetch, :query, :delete] do
    @impl true
    def unquote(op)(pid, input), do: with_repo(pid, &Collections.unquote(op)(&1, input))
  end
end
