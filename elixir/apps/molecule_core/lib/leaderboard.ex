defmodule Molecule.Database.LeaderboardMigration do
  use Ecto.Migration

  def change do
    create table(:leaderboard_events, primary_key: false) do
      add(:seq, :bigserial, primary_key: true)
      add(:id, :string, null: false)
      add(:metric, :string, null: false)
      add(:scope_key, :string)
      add(:user_id, :string, null: false)
      add(:value, :float, null: false)
      add(:occurred_at, :string, null: false)
    end

    create(index(:leaderboard_events, [:metric, :scope_key]))

    create table(:leaderboard_rollups, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:metric, :string, null: false)
      add(:scope_key, :string)
      add(:user_id, :string, null: false)
      add(:window_kind, :string, null: false)
      add(:window_start, :string, null: false)
      add(:window_end, :string, null: false)
      add(:rank, :integer, null: false)
      add(:score, :float, null: false)
    end

    create(index(:leaderboard_rollups, [:metric, :scope_key]))
  end
end

defmodule Molecule.Leaderboard do
  @moduledoc "Scope-isolated UTC leaderboard windows, competition ranks and transactional rollups."
  alias Molecule.Database, as: DB
  @events "leaderboard_events"
  @rollups "leaderboard_rollups"

  defp time(%DateTime{} = dt), do: DateTime.to_unix(dt, :millisecond)

  defp time(s) when is_binary(s) do
    case DateTime.from_iso8601(s) do
      {:ok, dt, _} -> time(dt)
      _ -> nil
    end
  end

  defp time(_), do: nil
  defp stamp(ms), do: DateTime.from_unix!(ms, :millisecond) |> DateTime.to_iso8601()
  defp midnight(date), do: DateTime.new!(date, ~T[00:00:00]) |> time() |> stamp()
  def resolve_window(window, now \\ DateTime.utc_now())
  def resolve_window("all-time", _), do: %{"start" => nil, "end" => nil}

  def resolve_window(%{"start" => a, "end" => b}, _) do
    cond do
      is_nil(time(a)) -> raise ArgumentError, "CustomWindow.start must be a valid Date"
      is_nil(time(b)) -> raise ArgumentError, "CustomWindow.end must be a valid Date"
      time(b) <= time(a) -> raise ArgumentError, "CustomWindow.end must be strictly after start"
      true -> %{"start" => stamp(time(a)), "end" => stamp(time(b))}
    end
  end

  def resolve_window(kind, now) do
    date = DateTime.from_unix!(time(now), :millisecond) |> DateTime.to_date()

    {a, b} =
      case kind do
        "daily" ->
          {date, Date.add(date, 1)}

        "weekly" ->
          start = Date.beginning_of_week(date)
          {start, Date.add(start, 7)}

        "monthly" ->
          {Date.beginning_of_month(date), Date.add(Date.end_of_month(date), 1)}

        _ ->
          raise ArgumentError, "Unknown window: #{kind}"
      end

    %{"start" => midnight(a), "end" => midnight(b)}
  end

  def in_window?(at, window),
    do:
      (is_nil(window["start"]) or time(at) >= time(window["start"])) and
        (is_nil(window["end"]) or time(at) < time(window["end"]))

  defp resolve(opts), do: resolve_window(opts["window"], opts["now"] || DateTime.utc_now())

  def compute_leaderboard(events, opts, aggregation \\ "sum") do
    window = resolve(opts)

    buckets =
      events
      |> Enum.with_index()
      |> Enum.reduce(%{}, fn {e, index}, acc ->
        if e["scopeKey"] == opts["scopeKey"] and in_window?(e["when"], window) do
          id = e["user_id"]
          t = time(e["when"])
          value = e["value"]

          Map.update(
            acc,
            id,
            %{
              id: id,
              score: if(aggregation == "count", do: 1, else: value),
              first: t,
              last: t,
              index: index
            },
            fn prev ->
              score =
                case aggregation do
                  "count" -> prev.score + 1
                  "sum" -> prev.score + value
                  "max" -> max(prev.score, value)
                  "latest" -> if t >= prev.last, do: value, else: prev.score
                end

              %{prev | score: score, first: min(prev.first, t), last: max(prev.last, t)}
            end
          )
        else
          acc
        end
      end)

    limit = Map.get(opts, "limit", map_size(buckets))

    unless is_integer(limit) and limit >= 0,
      do:
        raise(
          ArgumentError,
          "limit must be a non-negative integer, got #{if is_nil(limit), do: "null", else: limit}"
        )

    buckets
    |> Map.values()
    |> Enum.sort_by(fn b ->
      key =
        case opts["tieBreak"] do
          "earliest" -> b.first
          "user_id" -> :unicode.characters_to_binary(b.id, :utf8, :utf16)
          _ -> b.index
        end

      {-b.score, key, b.index}
    end)
    |> Enum.chunk_by(&(&1.score * 1.0))
    |> Enum.map_reduce(1, fn group, rank ->
      rows =
        for b <- group do
          row = %{"user_id" => b.id, "score" => b.score, "rank" => rank}
          if length(group) > 1, do: Map.put(row, "tied", true), else: row
        end

      {rows, rank + length(rows)}
    end)
    |> elem(0)
    |> List.flatten()
    |> Enum.slice(max(0, trunc(opts["offset"] || 0)), limit)
  end

  def record_metric(user, metric, value, at \\ DateTime.utc_now(), scope \\ nil) do
    unless is_number(value),
      do: raise(ArgumentError, "recordMetric value must be finite, got #{value}")

    DB.create(@events, %{
      "id" => Ecto.UUID.generate(),
      "metric" => metric,
      "user_id" => user,
      "value" => value,
      "scope_key" => scope,
      "occurred_at" => stamp(time(at))
    })

    :ok
  end

  defp condition(k, v, op \\ "="), do: %{"field" => k, "operator" => op, "value" => v}

  defp filter(opts) do
    scope =
      if opts["scopeKey"],
        do: condition("scope_key", opts["scopeKey"]),
        else: %{"field" => "scope_key", "operator" => "is_null"}

    [condition("metric", opts["metric"]), scope]
  end

  def get_leaderboard(opts, aggregation \\ "sum") do
    window = resolve(opts)

    bounds =
      for {k, op} <- [{"start", ">="}, {"end", "<"}],
          window[k],
          do: condition("occurred_at", window[k], op)

    rows =
      DB.find_many(@events, %{
        "where" => filter(opts) ++ bounds,
        "orderBy" => [%{"field" => "seq", "direction" => "asc"}]
      })

    events =
      for row <- rows,
          do: %{
            "user_id" => row["user_id"],
            "value" => row["value"],
            "when" => row["occurred_at"],
            "scopeKey" => row["scope_key"]
          }

    compute_leaderboard(events, opts, aggregation)
  end

  def rollup_leaderboard(opts, aggregation \\ "sum") do
    DB.with_transaction(fn ->
      opts = Map.put_new(opts, "now", DateTime.utc_now())
      full = get_leaderboard(Map.drop(opts, ~w(limit offset)), aggregation)
      w = resolve(opts)
      kind = if is_map(opts["window"]), do: "custom", else: opts["window"]
      start = w["start"] || stamp(0)

      DB.delete_many(
        @rollups,
        filter(opts) ++ [condition("window_kind", kind), condition("window_start", start)]
      )

      for entry <- full do
        DB.create(
          @rollups,
          Map.merge(Map.delete(entry, "tied"), %{
            "id" => Ecto.UUID.generate(),
            "scope_key" => opts["scopeKey"],
            "metric" => opts["metric"],
            "window_kind" => kind,
            "window_start" => start,
            "window_end" => w["end"] || "+275760-09-13T00:00:00.000Z"
          })
        )
      end

      full
    end)
  end

  def delete_events(metric, scope \\ nil) do
    DB.delete_many(
      @events,
      [condition("metric", metric)] ++ if(scope, do: [condition("scope_key", scope)], else: [])
    )

    :ok
  end
end
