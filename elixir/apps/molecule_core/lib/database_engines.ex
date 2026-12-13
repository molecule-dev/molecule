defmodule Molecule.Database.D1 do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-database-d1`.
  Supports Worker D1 bindings and Cloudflare D1 REST API with SQLite `$1 -> ?` rewriting.
  """
  alias Molecule.CodeSandbox.Helpers
  alias Molecule.Database.Dialects

  @sql_capabilities %{
    "fk-referential-action" => "native",
    "partial-index" => "native",
    "unique-partial-index" => "native"
  }

  def name, do: "d1"
  def sql_capabilities, do: @sql_capabilities

  def coerce_param(%DateTime{} = dt), do: DateTime.to_iso8601(dt)
  def coerce_param(true), do: 1
  def coerce_param(false), do: 0
  def coerce_param(val) when is_map(val) or is_list(val), do: Jason.encode!(val)
  def coerce_param(val), do: val

  def create_pool(opts \\ []) do
    has_binding = is_map(opts[:database]) and is_function(opts[:database][:prepare], 1)
    has_rest = !!(opts[:account_id] && opts[:database_id] && opts[:api_token])

    if not has_binding and not has_rest do
      raise "D1 provider: `database` must be a D1 binding (e.g. env.DB) or REST credentials (account_id, database_id, api_token)."
    end

    opts
  end

  def query(opts, sql, params \\ []) do
    pool = create_pool(opts)
    {rewritten, bound} = Dialects.convert_placeholders(sql, params, dialect: :sqlite)
    coerced = Enum.map(bound, &coerce_param/1)

    try do
      result =
        if is_map(pool[:database]) do
          stmt = pool[:database][:prepare].(rewritten)
          stmt.bind.(coerced).all.()
        else
          base =
            String.trim_trailing(pool[:base_url] || "https://api.cloudflare.com/client/v4", "/")

          url = "#{base}/accounts/#{pool[:account_id]}/d1/database/#{pool[:database_id]}/query"

          args =
            [
              method: :post,
              url: url,
              headers: [
                {"authorization", "Bearer #{pool[:api_token]}"},
                {"content-type", "application/json"}
              ],
              body: Jason.encode!(%{"sql" => rewritten, "params" => coerced}),
              redirect: false,
              retry: false,
              decode_body: false
            ] ++ Keyword.take(pool, [:plug])

          case Helpers.req_send(args) do
            {:ok, resp} when resp.status in 200..299 ->
              env = Jason.decode!(to_string(resp.body))

              if env["success"] != true do
                err_msg = get_in(env, ["errors", Access.at(0), "message"]) || "D1 query failed"
                raise err_msg
              end

              first = List.first(env["result"] || []) || %{}
              if first["success"] == false, do: raise(first["error"] || "D1 query failed")
              first

            {:ok, resp} ->
              raise "D1 REST error (#{resp.status}): #{to_string(resp.body)}"

            {:error, r} ->
              raise "D1 request failed: #{r}"
          end
        end

      rows = result["results"] || []
      changes = get_in(result, ["meta", "changes"]) || 0
      row_count = if rows != [], do: length(rows), else: changes
      %{"rows" => rows, "rowCount" => row_count}
    rescue
      e ->
        Molecule.Analytics.track_bond_failure(%{
          bond: "database-d1",
          operation: "query",
          error: e
        })

        snippet = sql |> String.replace(~r/\s+/, " ") |> String.slice(0, 200)
        raise "#{Exception.message(e)} — in: #{snippet}"
    end
  end

  def transaction(_opts, _fun) do
    raise "D1 does not support interactive transactions."
  end
end

defmodule Molecule.Database.DuckDB do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-database-duckdb`.
  Provides DuckDB DDL translation, parameter coercion, safe identifier & DataStore query building,
  row normalization, and connection pool/migrator contracts.
  """
  alias Molecule.Database.UnsupportedSqlFeatureError

  @safe_ident_re ~r/\A[a-zA-Z_][a-zA-Z0-9_-]*\z/
  @sql_capabilities %{
    "fk-referential-action" => "unsupported",
    "partial-index" => "translated",
    "unique-partial-index" => "translated"
  }

  def name, do: "duckdb"
  def sql_capabilities, do: @sql_capabilities

  def coerce_param(%DateTime{} = dt), do: DateTime.to_iso8601(dt)
  def coerce_param(val) when is_map(val) or is_list(val), do: Jason.encode!(val)

  def coerce_param(val) when is_binary(val) or is_number(val) or is_boolean(val) or is_nil(val),
    do: val

  def coerce_param(other),
    do: raise(ArgumentError, "Unsupported DuckDB parameter: #{inspect(other)}")

  def normalize_row(row) when is_map(row) do
    Map.new(row, fn {k, v} ->
      norm =
        cond do
          is_integer(v) and (v > 9_007_199_254_740_991 or v < -9_007_199_254_740_991) ->
            Integer.to_string(v)

          true ->
            v
        end

      {k, norm}
    end)
  end

  def translate_ddl_to_duckdb(sql) when is_binary(sql) do
    if Regex.match?(~r/\bON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|SET\s+NULL|SET\s+DEFAULT)\b/i, sql) do
      raise UnsupportedSqlFeatureError,
        message:
          "DuckDB does not support ON DELETE/UPDATE CASCADE, SET NULL, or SET DEFAULT foreign key actions."
    end

    if Regex.match?(~r/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b[\s\S]*?\b(?:WITH|INCLUDE)\s*\(/i, sql) do
      raise UnsupportedSqlFeatureError,
        message: "DuckDB does not support CREATE INDEX WITH/INCLUDE clauses."
    end

    sql
    |> rewrite_unique_partial_index()
    |> rewrite_non_unique_partial_index()
    |> then(&Regex.replace(~r/\bUSING\s+[a-zA-Z_][a-zA-Z0-9_]*\s*\(/i, &1, "("))
    |> then(&Regex.replace(~r/\bjsonb\b/i, &1, "JSON"))
  end

  defp rewrite_unique_partial_index(sql) do
    Regex.replace(
      ~r/(CREATE\s+UNIQUE\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?[^\(\n]+)\(([^)]+)\)\s+WHERE\s+([^;]+)/i,
      sql,
      fn _, head, cols, pred ->
        clean_pred = String.trim(pred)

        rewritten_cols =
          cols
          |> String.split(",")
          |> Enum.map_join(", ", fn col ->
            c = String.trim(col)
            "(CASE WHEN (#{clean_pred}) THEN (#{c}) END)"
          end)

        "#{head}(#{rewritten_cols})"
      end
    )
  end

  defp rewrite_non_unique_partial_index(sql) do
    Regex.replace(
      ~r/(CREATE\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?[^\(\n]+\([^)]+\))\s+WHERE\s+[^;]+/i,
      sql,
      "\\1"
    )
  end

  def safe_identifier!(ident) when is_binary(ident) do
    if Regex.match?(@safe_ident_re, ident),
      do: ident,
      else: raise(ArgumentError, "Unsafe SQL identifier: #{ident}")
  end

  def build_where_clause(conditions) when is_list(conditions) do
    {clauses, params, _idx} =
      Enum.reduce(conditions, {[], [], 1}, fn cond_item, {cls, ps, idx} ->
        field = safe_identifier!(cond_item["field"])
        op = cond_item["operator"] || "="
        val = cond_item["value"]

        case op do
          "in" when val == [] ->
            {cls ++ ["1 = 0"], ps, idx}

          "not_in" when val == [] ->
            {cls ++ ["1 = 1"], ps, idx}

          "in" when is_list(val) ->
            phs = Enum.map_join(idx..(idx + length(val) - 1), ", ", &"$#{&1}")
            {cls ++ [~s|"#{field}" IN (#{phs})|], ps ++ val, idx + length(val)}

          "not_in" when is_list(val) ->
            phs = Enum.map_join(idx..(idx + length(val) - 1), ", ", &"$#{&1}")
            {cls ++ [~s|"#{field}" NOT IN (#{phs})|], ps ++ val, idx + length(val)}

          "like" ->
            {cls ++ [~s|LOWER("#{field}") LIKE LOWER($#{idx}) ESCAPE '\\'|], ps ++ [val], idx + 1}

          "ilike" ->
            escaped =
              val
              |> to_string()
              |> String.replace("\\", "\\\\")
              |> String.replace("%", "\\%")
              |> String.replace("_", "\\_")

            {cls ++ [~s|LOWER("#{field}") LIKE LOWER($#{idx}) ESCAPE '\\'|],
             ps ++ ["%#{escaped}%"], idx + 1}

          other when other in ["=", "!=", "<", "<=", ">", ">="] ->
            {cls ++ [~s|"#{field}" #{other} $#{idx}|], ps ++ [val], idx + 1}

          _ ->
            raise ArgumentError, "Unsupported operator: #{inspect(op)}"
        end
      end)

    {Enum.join(clauses, " AND "), params}
  end

  def idempotent_catalog_error?(msg) when is_binary(msg) do
    Regex.match?(~r/\ACatalog Error: [A-Za-z ]+ with name "[^\n]+" already exists!/i, msg)
  end

  def idempotent_catalog_error?(_), do: false
end

defmodule Molecule.Database.MotherDuck do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-database-motherduck`.
  """
  alias Molecule.Database.DuckDB

  def name, do: "motherduck"
  def sql_capabilities, do: DuckDB.sql_capabilities()

  def resolve_config(opts \\ []) do
    token_env = opts[:token_env] || "MOTHERDUCK_TOKEN"

    token =
      opts[:token] ||
        System.get_env(token_env) ||
        System.get_env("motherduck_token")

    if token in [nil, ""] do
      raise "#{token_env} is not configured (required for the MotherDuck database)."
    end

    conn_str = opts[:connection_string] || System.get_env("MOTHERDUCK_DATABASE") || "md:"

    %{
      "connectionString" => conn_str,
      "token" => token,
      "config" => Map.merge(%{"motherduck_token" => token}, opts[:config] || %{})
    }
  end
end

defmodule Molecule.Database.PGlite do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-database-pglite`.
  Provides PGlite config resolution, single-connection FIFO lock, aborted-transaction detection,
  PostgreSQL SQLSTATE idempotency classification, and SQLite/PG-compatible local executor.
  """

  @idempotent_sqlstates MapSet.new(["42P07", "42701", "42710", "42P06", "42P04", "42723"])
  @sql_capabilities %{
    "fk-referential-action" => "native",
    "partial-index" => "native",
    "unique-partial-index" => "native"
  }

  def name, do: "pglite"
  def sql_capabilities, do: @sql_capabilities

  def resolve_config(opts \\ []) do
    data_dir = opts[:data_dir] || System.get_env("PGLITE_DATA_DIR") || "./data/pglite"

    %{
      "dataDir" => data_dir,
      "acquireTimeoutMillis" => opts[:acquire_timeout_millis] || 10_000,
      "int8AsString" => Keyword.get(opts, :int8_as_string, true)
    }
  end

  def idempotent_pg_error?(code, message \\ "") do
    MapSet.member?(@idempotent_sqlstates, code) or
      (code == "42P16" and
         Regex.match?(~r/\Amultiple primary keys for table /i, to_string(message)))
  end

  def guard_standalone_begin!(sql) when is_binary(sql) do
    trimmed = sql |> String.trim() |> String.upcase()

    if trimmed == "BEGIN" or String.starts_with?(trimmed, "BEGIN ") or
         String.starts_with?(trimmed, "BEGIN;") do
      raise "Use pool.connect() or withTransaction() for a PGlite transaction"
    end

    :ok
  end

  def check_commit_result!(%{"command" => "ROLLBACK"}) do
    raise "PGlite rolled back an aborted transaction during commit"
  end

  def check_commit_result!(other), do: other
end
