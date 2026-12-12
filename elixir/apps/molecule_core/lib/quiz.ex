defmodule Molecule.Quiz do
  @moduledoc "Grade six quiz formats, retaining UTF-16 edit distances and fractional credit."

  def normalize(text, opts \\ %{}) do
    text =
      if Map.get(opts, "trim", true),
        do: String.replace(text, ~r/^[\s\x{FEFF}]+|[\s\x{FEFF}]+$/u, ""),
        else: text

    text =
      if Map.get(opts, "collapseWhitespace", true),
        do: String.replace(text, ~r/[\s\x{FEFF}]+/u, " "),
        else: text

    text =
      if Map.get(opts, "caseInsensitive", true), do: String.downcase(text, :greek), else: text

    if Map.get(opts, "accentFold", true),
      do: String.replace(String.normalize(text, :nfd), ~r/[\x{300}-\x{36f}]/u, ""),
      else: text
  end

  defp units(text),
    do: for(<<unit::16 <- :unicode.characters_to_binary(text, :utf8, :utf16)>>, do: unit)

  def distance(a, a), do: 0

  def distance(a, b) do
    {long, short} =
      if byte_size(a) >= byte_size(b), do: {units(a), units(b)}, else: {units(b), units(a)}

    Enum.reduce(long, Enum.to_list(0..length(short)), fn char, [index | above] = previous ->
      {row, _} =
        Enum.zip([short, previous, above])
        |> Enum.map_reduce(index + 1, fn {other, diag, up}, left ->
          cost = min(min(up, left) + 1, diag + if(char == other, do: 0, else: 1))
          {cost, cost}
        end)

      [index + 1 | row]
    end)
    |> List.last()
  end

  def speed(elapsed, limit, factor)
      when is_number(elapsed) and is_number(limit) and limit > 0 and factor > 0,
      do: 1 + factor * max(0, 1 - max(0, elapsed) / limit)

  def speed(_, _, _), do: 1

  def grade(question, answer, options \\ %{}) do
    %{fraction: fraction, explanation: reason, isCorrect: correct} =
      evaluate(question["kind"], question["payload"], answer)

    bonus =
      if fraction > 0,
        do:
          speed(
            options["elapsedMs"],
            question["timeLimitMs"],
            options["speedBonusMaxFactor"] || 0.5
          ),
        else: 1

    %{
      "is_correct" => correct,
      "points_earned" => (question["points"] || 1) * fraction * bonus,
      "explanation" => reason
    }
  end

  defp result(score, reason \\ nil) do
    label =
      cond do
        score >= 1 -> "correct"
        score <= 0 -> "incorrect"
        true -> "partial"
      end

    %{isCorrect: score >= 1, fraction: min(1, max(0, score)), explanation: reason || label}
  end

  defp credit(count, total, _) when count == total, do: result(1)
  defp credit(_, _, %{"allowPartial" => false}), do: result(0)
  defp credit(count, total, _), do: result(count / total)

  def evaluate("true-false", p, a), do: result(if(p["correct"] === a, do: 1, else: 0))

  def evaluate("numeric", p, a) do
    cond do
      not is_number(a) -> result(0, "numeric.invalid")
      abs(a - p["correct"]) <= (p["tolerance"] || 0) -> result(1)
      true -> result(0, "numeric.outOfTolerance")
    end
  end

  def evaluate("matching", p, a) do
    count = Enum.count(p["pairs"], fn {key, v} -> a[key] == v end)
    credit(count, map_size(p["pairs"]), p)
  end

  def evaluate("fill-blank", p, a) do
    opts = p["match"] || %{}

    count =
      Enum.zip(p["blanks"], a)
      |> Enum.count(fn {blank, value} ->
        text = normalize(value || "", opts)
        text != "" and Enum.any?(blank["acceptedAnswers"], &(normalize(&1, opts) == text))
      end)

    credit(count, length(p["blanks"]), p)
  end

  def evaluate("type-answer", p, a) do
    opts = p["match"] || %{}
    max_distance = opts["maxEditDistance"] || 0
    text = normalize(a || "", opts)
    candidates = Enum.map(p["acceptedAnswers"], &normalize(&1, opts))

    cond do
      text == "" ->
        result(0)

      text in candidates ->
        result(1)

      max_distance > 0 and Enum.any?(candidates, &(distance(text, &1) <= max_distance)) ->
        result(1, "correct.fuzzy")

      true ->
        result(0)
    end
  end

  def evaluate("multi-choice", p, a) do
    correct = MapSet.new(p["correctIndices"], &trunc/1)
    n = p["optionCount"]

    submitted =
      for i <- a, is_number(i), trunc(i) == i, i >= 0, i < n, into: MapSet.new(), do: trunc(i)

    hits = MapSet.intersection(submitted, correct) |> MapSet.size()
    misses = MapSet.size(submitted) - hits
    size = MapSet.size(correct)

    cond do
      hits == size and misses == 0 -> result(1)
      p["allowPartial"] -> result(hits / max(1, size) - misses / max(n - size, 1))
      true -> result(0)
    end
  end

  def evaluate(kind, _, _), do: raise(ArgumentError, "Unsupported question kind: #{kind}")
end

defmodule Molecule.Quiz.Schema do
  @moduledoc "Strict input and result schemas corresponding to the published grading contracts."
  @text ~w(caseInsensitive trim collapseWhitespace accentFold)
  @kinds ~w(multi-choice true-false numeric type-answer fill-blank matching)
  def valid?(_, v) when not is_map(v), do: false

  def valid?("question", v),
    do:
      object(v, ~w(id kind payload points timeLimitMs)) and v["kind"] in @kinds and
        valid?(v["kind"], v["payload"]) and optional(v, "id", &is_binary/1) and
        nonnegative(v, ~w(points timeLimitMs))

  def valid?("gradeOptions", v),
    do:
      object(v, ~w(elapsedMs speedBonusMaxFactor)) and
        nonnegative(v, ~w(elapsedMs speedBonusMaxFactor))

  def valid?("gradeResult", v),
    do:
      object(v, ~w(is_correct points_earned explanation)) and is_boolean(v["is_correct"]) and
        is_number(v["points_earned"]) and v["points_earned"] >= 0 and
        optional(v, "explanation", &is_binary/1)

  def valid?("true-false", v), do: object(v, ["correct"]) and is_boolean(v["correct"])

  def valid?("numeric", v),
    do:
      object(v, ~w(correct tolerance)) and is_number(v["correct"]) and
        nonnegative(v, ["tolerance"])

  def valid?("matching", v),
    do:
      partial(v, ["pairs"]) and is_map(v["pairs"]) and
        Enum.all?(v["pairs"], fn {k, a} -> is_binary(k) and is_binary(a) end)

  def valid?("multi-choice", v),
    do:
      partial(v, ~w(correctIndices optionCount)) and integer(v["optionCount"]) and
        v["optionCount"] > 0 and
        is_list(v["correctIndices"]) and Enum.all?(v["correctIndices"], &integer/1)

  def valid?("fill-blank", v),
    do:
      partial(v, ~w(blanks match)) and optional(v, "match", &valid?("textMatchOptions", &1)) and
        match?([_ | _], v["blanks"]) and
        Enum.all?(v["blanks"], &(is_map(&1) and object(&1, ["acceptedAnswers"]) and answers(&1)))

  def valid?("type-answer", v),
    do:
      object(v, ~w(acceptedAnswers match)) and answers(v) and
        optional(v, "match", &valid?("fuzzyMatchOptions", &1))

  def valid?("fuzzyMatchOptions", v),
    do:
      optional(v, "maxEditDistance", &integer/1) and
        valid?("textMatchOptions", Map.delete(v, "maxEditDistance"))

  def valid?("textMatchOptions", v),
    do: object(v, @text) and Enum.all?(Map.values(v), &is_boolean/1)

  def valid?(_, _), do: false
  defp integer(n), do: is_number(n) and trunc(n) == n and n >= 0 and n <= 9_007_199_254_740_991

  defp answers(v),
    do: match?([_ | _], v["acceptedAnswers"]) and Enum.all?(v["acceptedAnswers"], &is_binary/1)

  defp partial(v, keys),
    do: object(v, ["allowPartial" | keys]) and optional(v, "allowPartial", &is_boolean/1)

  defp optional(v, key, check), do: not Map.has_key?(v, key) or check.(v[key])

  defp nonnegative(v, keys),
    do: Enum.all?(keys, fn k -> optional(v, k, &(is_number(&1) and &1 >= 0)) end)

  defp object(v, keys), do: map_size(Map.drop(v, keys)) == 0
end
