defmodule Molecule.RecurringSchedule do
  @moduledoc "UTC recurrence expansion with inclusive rule limits and half-open occurrence windows."
  @days ~w(MO TU WE TH FR SA SU)
  defp parse(%DateTime{} = dt), do: DateTime.to_unix(dt, :millisecond)

  defp parse(s) when is_binary(s) do
    with {:error, _} <- DateTime.from_iso8601(s),
         {:error, _} <- DateTime.from_iso8601(s <> "Z"),
         {:error, _} <- DateTime.from_iso8601(s <> "T00:00:00Z") do
      nil
    else
      {:ok, dt, _} -> parse(dt)
    end
  end

  defp parse(_), do: nil
  defp display(nil), do: "null"
  defp display(v) when is_map(v), do: "[object Object]"
  defp display(v) when is_list(v), do: Enum.map_join(v, ",", &display/1)
  defp display(v), do: to_string(v)
  defp show(r, k), do: display(Map.get(r, k, "undefined"))
  defp check(false, msg), do: raise(ArgumentError, msg)
  defp check(true, _), do: :ok

  def validate_rule(r) do
    check(is_map(r), "RecurrenceRule must be an object")

    check(
      r["frequency"] in ~w(DAILY WEEKLY MONTHLY YEARLY),
      "Invalid frequency: #{show(r, "frequency")}"
    )

    check(
      is_binary(r["startDate"]) and parse(r["startDate"]) != nil,
      "Invalid startDate: #{show(r, "startDate")}"
    )

    for k <- ~w(interval count),
        Map.has_key?(r, k),
        do:
          check(
            is_integer(r[k]) and r[k] > 0,
            "#{k} must be a positive integer, got #{show(r, k)}"
          )

    if Map.has_key?(r, "until"),
      do: check(parse(r["until"]) != nil, "Invalid until: #{show(r, "until")}")

    for {k, label, fun} <- [
          {"byDay", "byDay", &(&1 in @days)},
          {"byMonthDay", "byMonthDay value", &(&1 in -31..31 and &1 != 0)},
          {"byMonth", "byMonth value", &(&1 in 1..12)}
        ],
        list = r[k] do
      for d <- list, do: check(fun.(d), "Invalid #{label}: #{display(d)}")
      check(Enum.uniq(list) == list, "Duplicate #{k} values: #{Enum.join(list, ", ")}")
    end

    :ok
  end

  def next_occurrence(rule, after_date \\ nil, opts \\ %{}) do
    validate_rule(rule)
    lo = parse(after_date || rule["startDate"])
    check(lo != nil, "after must be a valid ISO date string or Date")
    if (opts["maxOccurrences"] || 1000) >= 1, do: occurrences(rule, lo, :infinity) |> Enum.at(0)
  end

  def expand_occurrences(rule, window, opts \\ %{}) do
    validate_rule(rule)
    lo = parse(window["start"])
    hi = parse(window["end"])

    check(
      lo != nil and hi != nil,
      "OccurrenceWindow.start and end must be valid ISO date strings"
    )

    if hi <= lo,
      do: [],
      else: occurrences(rule, lo, hi) |> Enum.take(max(1, ceil(opts["maxOccurrences"] || 1000)))
  end

  defp occurrences(rule, lo, hi) do
    start = parse(rule["startDate"])
    seed = DateTime.from_unix!(start, :millisecond)
    interval = rule["interval"] || 1
    last = parse(rule["until"]) || :infinity
    date = DateTime.to_date(seed)
    clock = DateTime.to_time(seed)
    limit = Date.diff(~D[9999-12-31], date)

    bound =
      case rule["frequency"] do
        "DAILY" -> limit
        "WEEKLY" -> div(limit, 7)
        "MONTHLY" -> (9999 - date.year) * 12 + 12 - date.month
        "YEARLY" -> 9999 - date.year
      end

    0..min(99999, div(bound, interval))
    |> Stream.flat_map(fn block -> candidates(date, rule, block * interval) end)
    |> Stream.map(&parse(DateTime.new!(&1, clock)))
    |> Stream.drop_while(&(&1 < start))
    |> Stream.take_while(&(&1 <= last and &1 < hi))
    |> Stream.take(rule["count"] || 70_000_000)
    |> Stream.drop_while(&(&1 < lo))
    |> Stream.map(&(DateTime.from_unix!(&1, :millisecond) |> DateTime.to_iso8601()))
  end

  defp defaults(v, default) when v in [nil, []], do: [default]
  defp defaults(v, _), do: v
  defp candidates(seed, %{"frequency" => "DAILY"}, n), do: [Date.add(seed, n)]

  defp candidates(seed, %{"frequency" => "WEEKLY"} = r, n) do
    day = Date.day_of_week(seed) - 1
    selected = defaults(r["byDay"], Enum.at(@days, day))

    for {d, i} <- Enum.with_index(@days),
        d in selected,
        n * 7 + i - day <= Date.diff(~D[9999-12-31], seed),
        do: Date.add(seed, n * 7 + i - day)
  end

  defp candidates(seed, r, n) do
    {y, months} =
      if r["frequency"] == "YEARLY" do
        {seed.year + n, defaults(r["byMonth"], seed.month)}
      else
        m = seed.month - 1 + n
        {seed.year + div(m, 12), [rem(m, 12) + 1]}
      end

    dates =
      for m <- months,
          last = Calendar.ISO.days_in_month(y, m),
          d <- defaults(r["byMonthDay"], seed.day),
          day = if(d < 0, do: last + d + 1, else: d),
          day in 1..last,
          date = Date.new!(y, m, day),
          r["byDay"] in [nil, []] or Enum.at(@days, Date.day_of_week(date) - 1) in r["byDay"],
          do: date

    Enum.sort(dates, Date)
  end
end
