defmodule Molecule.Models do
  @moduledoc "API model selection, scheduled pricing and regional token rates."
  @external_resource Path.expand("../priv/ai-models.json", __DIR__)
  @models @external_resource |> File.read!() |> Jason.decode!()
  @by_id Map.new(@models, &{&1["id"], &1})
  @rates ~w(inputPricePerMTok outputPricePerMTok cacheReadPricePerMTok cacheWritePricePerMTok)
  def all, do: @models
  def get(id), do: @by_id[id]
  def by_provider(provider), do: Enum.filter(all(), &(&1["provider"] == provider))
  def selectable?(model), do: !model["disabled"] && !model["supersededBy"]

  def available(providers),
    do: Enum.filter(all(), &(&1["provider"] in providers and selectable?(&1)))

  def ids, do: MapSet.new(Enum.filter(all(), &selectable?/1), & &1["id"])
  def base_rates(model, at), do: Map.take(effective(model, at), @rates)
  def peak_pricing(model, at), do: effective(model, at)["peakPricing"]
  def long_context_pricing(model, at), do: effective(model, at)["longContextPricing"]

  def resolve(id), do: resolve(get(id), map_size(@by_id))
  defp resolve(nil, _), do: nil
  defp resolve(_, 0), do: nil

  defp resolve(model, left) do
    if selectable?(model), do: model["id"], else: resolve(get(model["supersededBy"]), left - 1)
  end

  def effective(model, at) do
    {scheduled, base} = Map.pop(model, "scheduledPricing")

    with %{"effectiveFrom" => date} <- scheduled,
         {:ok, from, _} <- DateTime.from_iso8601(date),
         true <- DateTime.compare(at, from) != :lt do
      Map.merge(
        Map.drop(base, @rates),
        Map.take(scheduled, @rates ++ ["peakPricing", "longContextPricing"])
      )
    else
      _ -> base
    end
  end

  def region(model, requested) do
    regions = model["regions"] || ["us"]
    if requested in regions, do: requested, else: List.first(regions, "us")
  end

  def rates(model, requested, at, tokens) do
    current = effective(model, at)
    override = get_in(current, ["regionPricing", region(current, requested)])
    band = current["longContextPricing"]

    cond do
      override != nil ->
        price = override["inputPricePerMTok"]

        Map.merge(
          %{"cacheReadPricePerMTok" => price, "cacheWritePricePerMTok" => price},
          Map.take(override, @rates)
        )

      band != nil and is_number(tokens) and tokens > band["aboveInputTokens"] ->
        Map.take(band, @rates)

      true ->
        Map.take(current, @rates)
    end
  end

  def multiplier(nil, _, _), do: 1

  def multiplier(model, at, requested) do
    current = effective(model, at)
    peak = current["peakPricing"]

    cond do
      get_in(current, ["regionPricing", region(current, requested)]) != nil ->
        1

      is_nil(peak) ->
        1

      Enum.any?(peak["windows"], &active?(&1, at, peak["excludedDatesUtc"] || [])) ->
        peak["multiplier"]

      true ->
        1
    end
  end

  defp active?(window, at, excluded) do
    at = DateTime.shift_zone!(at, "Etc/UTC")
    minute = at.hour * 60 + at.minute
    start = window["startMinuteUtc"]
    stop = window["endMinuteUtc"]
    overnight = start > stop

    inside =
      if overnight, do: minute >= start or minute < stop, else: minute >= start and minute < stop

    date = Date.add(DateTime.to_date(at), if(overnight and minute < stop, do: -1, else: 0))
    days = window["daysOfWeekUtc"] || []

    inside and (days == [] or rem(Date.day_of_week(date), 7) in days) and
      Date.to_iso8601(date) not in excluded
  end
end
