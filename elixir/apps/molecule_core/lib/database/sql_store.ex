defmodule Molecule.Database.SQLStore do
  @moduledoc "Bound-parameter CRUD for SQLite, PostgreSQL and MySQL. Identifiers are checked before quoting."
  @behaviour Molecule.Database.Store
  alias Molecule.Database.{Dialects, PostgreSQL, MySQL, SQLite, EctoPool}
  @operators "=, !=, >, <, >=, <=, in, not_in, like, ilike, is_null, is_not_null"

  def clear_schema_cache do
    for {k, _} <- :persistent_term.get(), match?({__MODULE__, :gen_id, _, _}, k) do
      :persistent_term.erase(k)
    end

    :ok
  end

  defp dialect_for(PostgreSQL), do: :postgresql
  defp dialect_for(MySQL), do: :mysql
  defp dialect_for(_), do: :sqlite

  defp identifier(repo, name) do
    unless is_binary(name) and Regex.match?(~r/\A[a-zA-Z_][a-zA-Z0-9_-]*\z/, name),
      do: raise(ArgumentError, "Invalid SQL identifier: #{name}")

    quote = if repo == MySQL, do: "`", else: "\""
    quote <> name <> quote
  end

  defp run(repo, statement, values) do
    sql =
      if repo == PostgreSQL do
        Dialects.qmarks_to_dollars(statement)
      else
        statement
      end

    dialect = dialect_for(repo)
    coerced = Enum.map(values, &Dialects.coerce_param(dialect, &1))
    EctoPool.query(repo, sql, coerced)
  end

  defp placeholders(values), do: Enum.map_join(values, ", ", fn _ -> "?" end)
  defp where(_, []), do: {"", []}

  defp where(repo, items) do
    {parts, values} = Enum.map(items, &condition(repo, &1)) |> Enum.unzip()
    {" WHERE " <> Enum.join(parts, " AND "), Enum.concat(values)}
  end

  defp condition(repo, %{"field" => key, "operator" => op} = item) do
    field = identifier(repo, key)
    v = item["value"]

    cond do
      op in ~w(= != > < >= <=) ->
        if is_list(v),
          do:
            raise(
              ArgumentError,
              "'#{op}' operator takes one value, not a list (field \"#{key}\"); use 'in' for a list"
            )

        {"#{field} #{op} ?", [v]}

      op in ["in", "not_in"] ->
        unless is_list(v),
          do: raise(ArgumentError, "'#{op}' operator requires an array value (field \"#{key}\")")

        if v == [] do
          {if(op == "in", do: "1 = 0", else: "1 = 1"), []}
        else
          operator = if op == "in", do: "IN", else: "NOT IN"
          {"#{field} #{operator} (#{placeholders(v)})", v}
        end

      op in ["like", "ilike"] ->
        value =
          if op == "ilike",
            do: "%" <> String.replace(to_string(v), ~r/[%_\\]/, &("\\" <> &1)) <> "%",
            else: v

        cond do
          repo == PostgreSQL and op == "ilike" ->
            {"#{field} ILIKE ? ESCAPE '\\'", [value]}

          repo == MySQL ->
            {"LOWER(#{field}) LIKE LOWER(?) ESCAPE '\\\\'", [value]}

          true ->
            {"LOWER(#{field}) LIKE LOWER(?) ESCAPE '\\'", [value]}
        end

      op == "is_null" ->
        {"#{field} IS NULL", []}

      op == "is_not_null" ->
        {"#{field} IS NOT NULL", []}

      true ->
        raise ArgumentError,
              "Invalid SQL operator: #{op}. The operators are lowercase: #{@operators}."
    end
  end

  defp by_id(id), do: [%{"field" => "id", "operator" => "=", "value" => id}]
  @impl true
  def find_by_id(repo, table, id) do
    find_one(repo, table, by_id(id))
  rescue
    e ->
      if pg_invalid_text_rep?(repo, e), do: nil, else: reraise(e, __STACKTRACE__)
  end

  @impl true
  def find_one(repo, table, conditions),
    do: List.first(find_many(repo, table, %{"where" => conditions, "limit" => 1}))

  @impl true
  def find_many(repo, table, opts) do
    name = identifier(repo, table)
    {filter, args} = where(repo, opts["where"] || [])

    columns =
      if select = opts["select"],
        do: Enum.map_join(select, ", ", &identifier(repo, &1)),
        else: "*"

    ordering =
      Enum.map_join(opts["orderBy"] || [], ", ", fn order ->
        dir = if String.downcase(order["direction"] || "asc") == "desc", do: "DESC", else: "ASC"
        identifier(repo, order["field"]) <> " " <> dir
      end)

    order = if ordering == "", do: "", else: " ORDER BY " <> ordering
    limit = min(10_000, nonnegative(opts["limit"], 10_000))
    offset = nonnegative(opts["offset"], 0)

    run(
      repo,
      "SELECT #{columns} FROM #{name}#{filter}#{order} LIMIT #{limit} OFFSET #{offset}",
      args
    ).rows
  end

  defp nonnegative(nil, default), do: default
  defp nonnegative(n, _default) when is_number(n), do: max(0, floor(n))

  defp nonnegative(n, default) when is_binary(n) do
    case Integer.parse(String.trim(n)) do
      {int, ""} -> max(0, int)
      _ -> default
    end
  end

  defp nonnegative(_, default), do: default

  defp pg_invalid_text_rep?(PostgreSQL, %{postgres: %{code: code}}),
    do: to_string(code) in ["22P02", "invalid_text_representation"]

  defp pg_invalid_text_rep?(_, _), do: false

  @impl true
  def count(repo, table, conditions) do
    {filter, args} = where(repo, conditions)

    [%{"count" => n}] =
      run(repo, "SELECT COUNT(*) AS count FROM #{identifier(repo, table)}#{filter}", args).rows

    n
  end

  defp generate_id?(repo, table) do
    key = {__MODULE__, :gen_id, repo, table}

    case :persistent_term.get(key, :miss) do
      :miss ->
        val = compute_generate_id?(repo, table)
        :persistent_term.put(key, val)
        val

      val ->
        val
    end
  end

  defp compute_generate_id?(SQLite, table) do
    case run(SQLite, "SELECT type, pk FROM pragma_table_info(?) WHERE name='id' LIMIT 1", [table]).rows do
      [] -> false
      [row] -> not (row["pk"] > 0 and String.upcase(row["type"]) == "INTEGER")
    end
  end

  defp compute_generate_id?(repo, table) do
    schema = if repo == MySQL, do: "DATABASE()", else: "current_schema()"

    run(
      repo,
      "SELECT 1 FROM information_schema.columns WHERE table_schema=#{schema} AND table_name=? AND column_name='id' LIMIT 1",
      [table]
    ).rows != []
  end

  @impl true
  def create(repo, table, data) do
    name = identifier(repo, table)

    data =
      if not Map.has_key?(data, "id") and generate_id?(repo, table),
        do: Map.put(data, "id", Ecto.UUID.generate()),
        else: data

    {keys, args} = Enum.unzip(data)
    fields = Enum.map_join(keys, ", ", &identifier(repo, &1))
    sql = "INSERT INTO #{name} (#{fields}) VALUES (#{placeholders(args)})"
    mutation(repo, sql, args, table, data["id"])
  end

  # Exqlite omits column metadata from DML results, including RETURNING *.
  defp mutation(SQLite, sql, args, table, _) do
    columns = SQLite.query!("SELECT * FROM #{identifier(SQLite, table)} LIMIT 0").columns
    coerced = Enum.map(args, &Dialects.coerce_param(:sqlite, &1))
    result = SQLite.query!(sql <> " RETURNING *", coerced)

    row =
      case result.rows do
        [values] -> Map.new(Enum.zip(columns, values))
        _ -> nil
      end

    %{data: row, affected: result.num_rows}
  end

  defp mutation(MySQL, sql, args, table, id) do
    result = run(MySQL, sql, args)
    %{data: if(id, do: find_by_id(MySQL, table, id)), affected: result.rowCount}
  end

  defp mutation(repo, sql, args, _, _) do
    result = run(repo, sql <> " RETURNING *", args)
    %{data: List.first(result.rows), affected: length(result.rows)}
  end

  defp update(repo, table, conditions, data) do
    {keys, args} = Enum.unzip(data)
    assignments = Enum.map_join(keys, ", ", &(identifier(repo, &1) <> " = ?"))
    {filter, where_args} = where(repo, conditions)
    {"UPDATE #{identifier(repo, table)} SET #{assignments}#{filter}", args ++ where_args}
  end

  @impl true
  def update_by_id(repo, table, id, data) when map_size(data) == 0 do
    row = find_by_id(repo, table, id)
    %{data: row, affected: if(row, do: 1, else: 0)}
  end

  def update_by_id(repo, table, id, data) do
    {sql, args} = update(repo, table, by_id(id), data)
    mutation(repo, sql, args, table, id)
  rescue
    e ->
      if pg_invalid_text_rep?(repo, e),
        do: %{data: nil, affected: 0},
        else: reraise(e, __STACKTRACE__)
  end

  @impl true
  def update_many(_, _, [], _),
    do:
      raise(
        ArgumentError,
        "updateMany requires at least one WHERE condition to prevent accidental full-table updates"
      )

  def update_many(repo, table, conditions, data) do
    {sql, args} = update(repo, table, conditions, data)
    %{data: nil, affected: run(repo, sql, args).rowCount}
  end

  @impl true
  def delete_by_id(repo, table, id) do
    delete_many(repo, table, by_id(id))
  rescue
    e ->
      if pg_invalid_text_rep?(repo, e),
        do: %{data: nil, affected: 0},
        else: reraise(e, __STACKTRACE__)
  end

  @impl true
  def delete_many(_, _, []),
    do:
      raise(
        ArgumentError,
        "deleteMany requires at least one WHERE condition to prevent accidental full-table deletes"
      )

  def delete_many(repo, table, conditions) do
    {filter, args} = where(repo, conditions)

    %{
      data: nil,
      affected: run(repo, "DELETE FROM #{identifier(repo, table)}#{filter}", args).rowCount
    }
  end
end
