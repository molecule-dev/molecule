defmodule Molecule.Ranking do
  @moduledoc "Vote and time based scores with epoch milliseconds or ISO 8601 inputs."
  def epoch_ms(%DateTime{} = dt), do: DateTime.to_unix(dt, :millisecond)
  def epoch_ms(ms) when is_number(ms), do: ms

  def epoch_ms(text) when is_binary(text) do
    case DateTime.from_iso8601(text) do
      {:ok, dt, _} ->
        epoch_ms(dt)

      _ ->
        case Date.from_iso8601(text) do
          {:ok, date} -> epoch_ms(DateTime.new!(date, ~T[00:00:00], "Etc/UTC"))
          _ -> raise ArgumentError, "rank-score: invalid timestamp: #{text}"
        end
    end
  end

  def hours_between(start, finish), do: (finish - start) / 3_600_000
  def sign(n) when n < 0, do: -1
  def sign(n) when n > 0, do: 1
  def sign(_), do: 0

  def score("score", item, _), do: item["ups"] - item["downs"]

  def score("reddit-controversial", %{"ups" => up, "downs" => down}, _) do
    if up <= 0 or down <= 0, do: 0, else: (up + down) * (min(up, down) / max(up, down))
  end

  def score("reddit-best", %{"ups" => up, "downs" => down}, _) do
    n = up + down

    if n == 0 do
      0
    else
      z = 1.2815515655446
      p = up / n
      left = p + z * z / (2 * n)
      right = z * :math.sqrt((p * (1 - p) + z * z / (4 * n)) / n)
      max(0, (left - right) / (1 + z * z / n))
    end
  end

  def score("reddit-hot", item, ctx) do
    points = score("score", item, ctx)
    age = (epoch_ms(ctx["now"]) - epoch_ms(item["createdAt"])) / 1000
    sign(points) * :math.log10(max(abs(points), 1)) - age / 45_000
  end

  def score(name, item, ctx) when name in ["hn", "recency"] do
    age = max(0, hours_between(epoch_ms(item["createdAt"]), epoch_ms(ctx["now"])))
    numerator = if name == "hn", do: max(0, score("score", item, ctx)) - 1, else: 1
    numerator / :math.pow(age + 2, ctx["gravity"] || 1.8)
  end

  def score(name, _, _), do: raise(ArgumentError, "rank-score: unknown algorithm: #{name}")
end

defmodule Molecule.SpacedRepetition do
  @moduledoc "SM-2 review scheduling with an injectable UTC clock."
  def default_ease_factor, do: 2.5
  def min_ease_factor, do: 1.3

  def initial(now \\ DateTime.utc_now()) do
    %{
      "ease_factor" => default_ease_factor(),
      "interval_days" => 0,
      "repetitions" => 0,
      "lapses" => 0,
      "next_review" => timestamp(now)
    }
  end

  def review(state, quality, now \\ DateTime.utc_now()) when quality in 0..5 do
    gap = 5 - quality
    ease = max(min_ease_factor(), state["ease_factor"] + (0.1 - gap * (0.08 + gap * 0.02)))
    repetitions = if quality < 3, do: 0, else: state["repetitions"] + 1

    interval =
      case repetitions do
        n when n <= 1 -> 1
        2 -> 6
        _ -> round(state["interval_days"] * ease)
      end

    lapses = if quality < 3, do: state["lapses"] + 1, else: state["lapses"]

    %{
      "ease_factor" => ease,
      "interval_days" => interval,
      "repetitions" => repetitions,
      "lapses" => lapses,
      "next_review" => timestamp(DateTime.add(now, interval, :day))
    }
  end

  defp timestamp(now),
    do:
      now
      |> DateTime.to_unix(:millisecond)
      |> DateTime.from_unix!(:millisecond)
      |> DateTime.to_iso8601()
end
