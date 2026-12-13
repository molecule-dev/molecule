defmodule Molecule.ImportExport.CSV do
  @moduledoc "Bounded CSV input and batch imports through the configured Molecule store."
  use Agent
  @behaviour Molecule.ImportExport
  alias Molecule.Database

  @operators %{
    "eq" => "=",
    "neq" => "!=",
    "gt" => ">",
    "gte" => ">=",
    "lt" => "<",
    "lte" => "<=",
    "in" => "in",
    "notIn" => "not_in",
    "like" => "like"
  }
  def start_link(opts), do: Agent.start_link(fn -> {opts, %{}} end, Keyword.take(opts, [:name]))
  defp config(pid), do: Agent.get(pid, &elem(&1, 0))
  @impl true
  def get_job_status(pid, id),
    do: Agent.get(pid, fn {_, jobs} -> Map.get(jobs, id, %{jobId: id, status: "pending"}) end)

  defp save(pid, id, status),
    do:
      Agent.update(pid, fn {opts, jobs} ->
        {opts, Map.put(jobs, id, Map.put(status, :jobId, id))}
      end)

  @impl true
  def import_csv(pid, table, data, opts) do
    job(pid, table, opts, fn config ->
      text = read(data, config[:max_import_bytes] || 52_428_800)
      parse_csv(text, config[:delimiter] || ",", config[:max_import_rows] || 250_000)
    end)
  end

  @impl true
  def import_json(pid, table, data, opts) do
    job(pid, table, opts, fn _ ->
      Enum.map(data, fn
        m when is_map(m) -> m
        v -> %{"value" => v}
      end)
    end)
  end

  defp read(binary, limit) when is_binary(binary), do: read([binary], limit)

  defp read(stream, limit) do
    {chunks, _} =
      Enum.reduce(stream, {[], 0}, fn chunk, {acc, n} ->
        size = n + byte_size(chunk)

        if size > limit,
          do:
            raise(
              ArgumentError,
              "This import is larger than #{limit} bytes, and was not read past that. Pass a larger maxImportBytes to the provider to import it."
            )

        {[chunk | acc], size}
      end)

    chunks |> Enum.reverse() |> IO.iodata_to_binary() |> String.replace_invalid()
  end

  defp job(pid, table, opts, load) do
    id = Ecto.UUID.generate()
    save(pid, id, %{status: "processing"})

    try do
      cfg = config(pid)
      size = opts["batchSize"] || cfg[:default_batch_size] || 1000
      unless is_integer(size) and size > 0, do: raise(ArgumentError, "batchSize must be positive")
      rows = load.(cfg)
      total = length(rows)
      initial = %{jobId: id, totalRows: total, importedRows: 0, skippedRows: 0, errors: []}

      result =
        rows
        |> Enum.with_index(1)
        |> Enum.chunk_every(size)
        |> Enum.reduce(initial, fn batch, acc ->
          result =
            Enum.reduce(batch, acc, fn {row, index}, a -> insert(table, row, index, opts, a) end)

          if cb = opts["onProgress"] do
            processed = result.importedRows + result.skippedRows
            cb.(%{processed: processed, total: total, percentage: round(processed / total * 100)})
          end

          result
        end)

      result = %{result | errors: Enum.reverse(result.errors)}
      save(pid, id, %{status: "completed", result: result})
      result
    rescue
      e ->
        save(pid, id, %{status: "failed", error: Exception.message(e)})
        reraise e, __STACKTRACE__
    end
  end

  defp insert(table, row, index, opts, acc) do
    mapping = opts["mapping"] || %{}
    mapped = Map.new(row, fn {k, v} -> {mapping[k] || k, v} end)

    if opts["validateRow"] && !opts["validateRow"].(mapped) do
      %{acc | skippedRows: acc.skippedRows + 1}
    else
      try do
        Database.create(table, mapped)
        %{acc | importedRows: acc.importedRows + 1}
      rescue
        e ->
          msg = Exception.message(e)

          duplicate =
            String.contains?(String.downcase(msg), [
              "duplicate key",
              "unique constraint",
              "unique_violation",
              "already exists"
            ])

          errors =
            if opts["skipDuplicates"] && duplicate,
              do: acc.errors,
              else: [%{row: index, message: msg} | acc.errors]

          %{acc | errors: errors, skippedRows: acc.skippedRows + 1}
      end
    end
  end

  @impl true
  def export_json(pid, table, query) do
    cap = config(pid)[:max_export_rows] || 50_000

    filters =
      for f <- query["filters"] || [],
          do: Map.put(f, "operator", Map.get(@operators, f["operator"], "="))

    opts =
      for {k, v} <- [
            {"where", filters},
            {"select", query["columns"]},
            {"orderBy", query["orderBy"]}
          ],
          v not in [nil, []],
          into: %{},
          do: {k, v}

    Database.find_many(table, Map.put(opts, "limit", min(query["limit"] || cap, cap)))
  end

  @impl true
  def export_csv(pid, table, q),
    do: format_csv(export_json(pid, table, q), q["columns"], config(pid)[:delimiter] || ",")

  @impl true
  def export_excel(pid, table, q), do: format_excel(export_json(pid, table, q), q["columns"])

  def parse_csv(text, delimiter \\ ",", limit \\ :infinity) do
    <<separator::utf8>> = delimiter

    text =
      case text do
        <<0xFEFF::utf8, rest::binary>> -> rest
        _ -> text
      end

    case scan(text, separator, limit, false, "", [], [], 0) |> Enum.reverse() do
      [] ->
        []

      [headers | rows] ->
        Enum.map(rows, fn row ->
          Map.new(Enum.zip(headers, row ++ List.duplicate("", length(headers))))
        end)
    end
  end

  defp scan("", _, max, _, field, cols, rows, n), do: elem(push([field | cols], rows, n, max), 0)

  defp scan(<<?", ?", tail::binary>>, s, m, true, f, c, r, n),
    do: scan(tail, s, m, true, f <> "\"", c, r, n)

  defp scan(<<?", tail::binary>>, s, m, q, f, c, r, n), do: scan(tail, s, m, !q, f, c, r, n)

  defp scan(<<x::utf8, tail::binary>>, s, m, false, f, c, r, n) when x in [13, 10] do
    rest =
      case {x, tail} do
        {13, <<10, t::binary>>} -> t
        _ -> tail
      end

    {rows, count} = push([f | c], r, n, m)
    scan(rest, s, m, false, "", [], rows, count)
  end

  defp scan(<<s::utf8, tail::binary>>, s, m, false, f, c, r, n),
    do: scan(tail, s, m, false, "", [f | c], r, n)

  defp scan(<<x::utf8, tail::binary>>, s, m, q, f, c, r, n),
    do: scan(tail, s, m, q, <<f::binary, x::utf8>>, c, r, n)

  defp push(row, rows, n, max) do
    cond do
      Enum.all?(row, &(&1 == "")) ->
        {rows, n}

      n > max ->
        raise ArgumentError,
              "This CSV has more than #{max} rows, and was not read past that. Pass a larger maxImportRows to the provider to import it."

      true ->
        {[Enum.reverse(row) | rows], n + 1}
    end
  end

  defp values([], _), do: []

  defp values([first | _] = rows, columns) do
    keys = columns || Map.keys(first)
    [keys | Enum.map(rows, fn row -> Enum.map(keys, &row[&1]) end)]
  end

  def format_csv(rows, columns \\ nil, delimiter \\ ",") do
    Enum.map_join(values(rows, columns), "\n", fn row ->
      Enum.map_join(row, delimiter, &field(&1, delimiter))
    end)
  end

  defp string(nil), do: ""
  defp string(v) when is_map(v), do: "[object Object]"
  defp string(v) when is_list(v), do: Enum.map_join(v, ",", &string/1)
  defp string(v) when is_float(v) and trunc(v) == v, do: to_string(trunc(v))
  defp string(v), do: to_string(v)

  defp field(v, d) do
    raw = string(v)
    number = is_number(v) or Regex.match?(~r/^-?[0-9]+(?:\.[0-9]+)?$/, raw)

    s =
      if !number and String.starts_with?(raw, ["=", "+", "-", "@", "\t", "\r"]),
        do: "'" <> raw,
        else: raw

    if String.contains?(s, [d, "\"", "\n", "\r"]),
      do: "\"" <> String.replace(s, "\"", "\"\"") <> "\"",
      else: s
  end

  def format_excel(rows, columns \\ nil) do
    head = ~s|<?xml version="1.0"?>\n<?mso-application progid="Excel.Sheet"?>\n|

    fields =
      for row <- values(rows, columns) do
        cells =
          Enum.map_join(row, fn v ->
            type = if is_number(v), do: "Number", else: "String"

            text =
              string(v)
              |> String.replace("&", "&amp;")
              |> String.replace("<", "&lt;")
              |> String.replace(">", "&gt;")
              |> String.replace("\"", "&quot;")

            ~s|<Cell><Data ss:Type="#{type}">#{text}</Data></Cell>|
          end)

        "<Row>" <> cells <> "</Row>"
      end

    head <>
      Enum.join(
        [
          ~s|<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">|,
          ~s|<Worksheet ss:Name="Sheet1">|,
          "<Table>"
        ] ++ fields ++ ["</Table>", "</Worksheet>", "</Workbook>"],
        if(rows == [], do: "", else: "\n")
      )
  end
end
