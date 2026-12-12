defmodule Molecule.Database.AuditMigration do
  use Ecto.Migration

  def change do
    create table(:audit_log, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:actor, :string, null: false)
      add(:action, :string, null: false)
      add(:resource, :string, null: false)
      add(:resource_id, :string)
      add(:details, :text)
      add(:ip, :string)
      add(:user_agent, :text)
      add(:timestamp, :string, null: false)
    end

    create(index(:audit_log, [:timestamp, :id]))
    create(index(:audit_log, [:resource, :resource_id]))
    create(index(:audit_log, [:actor, :timestamp]))
  end
end

defmodule Molecule.Audit.Records do
  @moduledoc false
  @fields ~w(id actor action resource resourceId details ip userAgent timestamp)
  def record(entry) do
    entry
    |> Map.take(@fields)
    |> Map.put("id", Ecto.UUID.generate())
    |> Map.put("timestamp", iso(DateTime.utc_now(:millisecond)))
  end

  def iso(%DateTime{} = dt),
    do:
      dt
      |> DateTime.to_unix(:millisecond)
      |> DateTime.from_unix!(:millisecond)
      |> DateTime.to_iso8601()

  def iso(text) when is_binary(text) do
    {:ok, dt, _} = DateTime.from_iso8601(text)
    iso(dt)
  end

  def filters(q) do
    exact =
      for field <- ~w(actor action resource resourceId),
          q[field] not in [nil, ""],
          do: {field, :eq, q[field]}

    dates =
      for {key, op} <- [{"startDate", :gte}, {"endDate", :lte}],
          q[key],
          do: {"timestamp", op, iso(q[key])}

    exact ++ dates
  end

  def page(q, fetch) do
    page = q["page"] || 1
    size = q["perPage"] || 20
    {data, total} = fetch.((page - 1) * size, size)

    %{
      "data" => data,
      "page" => page,
      "perPage" => size,
      "total" => total,
      "totalPages" => ceil(total / size)
    }
  end

  def ordered(record, fields \\ @fields),
    do: Jason.OrderedObject.new(for k <- fields, Map.has_key?(record, k), do: {k, record[k]})

  def export(records, "json"), do: Jason.encode!(Enum.map(records, &ordered/1), pretty: true)

  def export(records, "csv") do
    lines =
      for row <- records do
        Enum.map_join(@fields, ",", fn k ->
          case {k, row[k]} do
            {_, nil} -> ""
            {"details", data} -> escape(Jason.encode!(data))
            {_, value} -> escape(value)
          end
        end)
      end

    Enum.join([Enum.join(@fields, ",") | lines], "\n")
  end

  defp escape(s) do
    if String.contains?(s, ["\r", "\n", ",", "\""]),
      do: "\"" <> String.replace(s, "\"", "\"\"") <> "\"",
      else: s
  end
end

defmodule Molecule.Audit.Database do
  @behaviour Molecule.Audit
  alias Molecule.Audit.Records
  import Ecto.Query

  @fields %{
    "actor" => :actor,
    "action" => :action,
    "resource" => :resource,
    "resourceId" => :resource_id,
    "ip" => :ip,
    "userAgent" => :user_agent,
    "details" => :details,
    "timestamp" => :timestamp,
    "id" => :id
  }
  defp table(opts), do: opts[:table_name] || "audit_log"
  @impl true
  def log(opts, entry) do
    record = Records.record(entry)

    row =
      Map.new(@fields, fn {k, col} ->
        {col, if(k == "details" && record[k], do: Jason.encode!(record[k]), else: record[k])}
      end)

    {1, _} = Molecule.Database.repo().insert_all(table(opts), [row])
    :ok
  end

  defp build(opts, query) do
    Enum.reduce(Records.filters(query), from(a in table(opts)), fn {key, op, v}, q ->
      col = Map.fetch!(@fields, key)

      case op do
        :eq -> where(q, [a], field(a, ^col) == ^v)
        :lte -> where(q, [a], field(a, ^col) <= ^v)
        :gte -> where(q, [a], field(a, ^col) >= ^v)
      end
    end)
  end

  defp rows(query) do
    fields = Map.values(@fields)
    sql = from(a in query, order_by: [desc: a.timestamp, desc: a.id], select: map(a, ^fields))

    for row <- Molecule.Database.repo().all(sql) do
      for {key, col} <- @fields,
          not is_nil(row[col]),
          into: %{},
          do: {key, if(key == "details", do: Jason.decode!(row[col]), else: row[col])}
    end
  end

  @impl true
  def query(opts, q) do
    sql = build(opts, q)

    Records.page(q, fn offset, size ->
      {rows(from(a in sql, limit: ^size, offset: ^offset)),
       Molecule.Database.repo().one(from(a in sql, select: count(a.id)))}
    end)
  end

  @impl true
  def export(opts, q, "json") do
    fields = ~w(id actor action resource timestamp resourceId details ip userAgent)
    rows(build(opts, q)) |> Enum.map(&Records.ordered(&1, fields)) |> Jason.encode!(pretty: true)
  end

  def export(opts, q, format), do: Records.export(rows(build(opts, q)), format)
end

defmodule Molecule.Audit.File do
  @moduledoc "Single-node, rotating NDJSON audit log. Verify the opened inode before reading or appending."
  @behaviour Molecule.Audit
  alias Molecule.Audit.Records

  defp config(opts) do
    prefix = opts[:file_prefix] || "audit"
    size = opts[:max_file_size] || 10_485_760

    unless Regex.match?(~r/\A[a-zA-Z0-9][a-zA-Z0-9._-]*\z/, prefix),
      do: raise(ArgumentError, "Audit file prefix must be a name without path separators.")

    unless is_integer(size) and size in 1..9_007_199_254_740_991,
      do: raise(ArgumentError, "Audit log rotation size must be positive.")

    {Path.expand(opts[:directory] || "./audit-logs"), prefix, size}
  end

  @impl true
  def log(opts, entry) do
    {dir, prefix, max_size} = config(opts)
    record = Records.record(entry)
    line = Jason.encode!(Records.ordered(record)) <> "\n"
    date = binary_part(record["timestamp"], 0, 10)
    stem = prefix <> "-" <> date

    :global.trans(
      {{__MODULE__, dir, prefix}, self()},
      fn ->
        base = Path.join(dir, stem <> ".ndjson")
        latest = files(dir, stem <> "-") |> Enum.max(fn -> base end)

        path =
          case File.lstat(latest) do
            {:ok, %{type: :regular, size: size}}
            when size > 0 and size + byte_size(line) > max_size ->
              Path.join(
                dir,
                stem <> "-" <> to_string(System.system_time(:nanosecond)) <> ".ndjson"
              )

            _ ->
              latest
          end

        checked(path, :append, fn fd -> :ok = :file.write(fd, line) end)
      end,
      [node()]
    )
  end

  defp checked(path, mode, fun) do
    flags =
      case File.lstat(path) do
        {:error, :enoent} when mode == :append -> [:exclusive, :append]
        {:ok, %{type: :regular, links: 1}} -> [mode]
        _ -> raise File.Error, reason: :eacces, action: "access audit log", path: path
      end

    File.open!(path, [:raw, :binary | flags], fn fd ->
      {:ok, stat} = :file.read_file_info(fd)

      %{inode: inode, major_device: device, type: :regular, links: 1} =
        File.Stat.from_record(stat)

      %{inode: ^inode, major_device: ^device, type: :regular, links: 1} = File.lstat!(path)
      if mode == :append, do: File.chmod!(path, 0o600)
      fun.(fd)
    end)
  end

  defp files(dir, prefix) do
    case File.ls(dir) do
      {:ok, files} ->
        for f <- files,
            String.starts_with?(f, prefix),
            String.ends_with?(f, ".ndjson"),
            do: Path.join(dir, f)

      _ ->
        []
    end
  end

  defp records(opts, q) do
    {dir, prefix, _} = config(opts)
    filters = Records.filters(q)

    files(dir, prefix)
    |> Enum.flat_map(&read/1)
    |> Enum.filter(fn record ->
      Enum.all?(filters, fn
        {k, :eq, v} -> record[k] == v
        {k, :gte, v} -> record[k] >= v
        {k, :lte, v} -> record[k] <= v
      end)
    end)
    |> Enum.sort_by(&{&1["timestamp"], &1["id"]}, :desc)
  end

  defp read(path) do
    checked(path, :read, fn fd ->
      IO.binstream(fd, :line) |> Enum.flat_map(&parse/1)
    end)
  rescue
    _ in [File.Error, MatchError, IO.StreamError] -> []
  end

  defp parse(line) do
    with {:ok, record} when is_map(record) <- Jason.decode(line),
         true <- Enum.all?(~w(id actor action resource timestamp), &is_binary(record[&1])),
         {:ok, dt, _} <- DateTime.from_iso8601(record["timestamp"]) do
      [Map.put(record, "timestamp", Records.iso(dt))]
    else
      _ -> []
    end
  end

  @impl true
  def query(opts, q) do
    data = records(opts, q)
    Records.page(q, fn offset, size -> {Enum.slice(data, offset, size), length(data)} end)
  end

  @impl true
  def export(opts, q, format), do: Records.export(records(opts, q), format)
end
