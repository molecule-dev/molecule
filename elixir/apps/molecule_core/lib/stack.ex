defmodule Molecule.Stack do
  @moduledoc "Parse V8 and Mozilla stacks and group failures by normalized top frames."
  @alias_suffix ~r/\s+\[as\s+[^\]]+\]\s*$/
  def parse(text) do
    case (text || "")
         |> String.split("\n")
         |> Enum.map(&String.trim/1)
         |> Enum.reject(&(&1 == "")) do
      [] ->
        []

      [first | rest] = lines ->
        if(String.contains?(first, "@") or Regex.match?(~r/^at\b/, first), do: lines, else: rest)
        |> Enum.map(&frame/1)
    end
  end

  defp frame("at <anonymous>" = raw), do: make(raw, "<anonymous>", "", false, false)

  defp frame("at " <> _ = raw) do
    [name, loc] = Regex.run(~r/^at\s+(?:(.+?)\s+\()?(.*?)\)?$/, raw, capture: :all_but_first)
    name = String.trim(name) |> String.replace(@alias_suffix, "")
    loc = String.trim(loc) |> String.replace_prefix("(", "")
    eval = name == "eval" or Regex.match?(~r/\beval at\b/, loc)
    loc = if eval, do: extract(loc, ~r/eval at .+?, (.+)$/), else: loc
    {name, loc} = if loc == "" and String.contains?(name, ":"), do: {"", name}, else: {name, loc}

    make(
      raw,
      if(String.ends_with?(name, ".<anonymous>"), do: "", else: name),
      loc,
      eval,
      String.contains?(raw, "(native)")
    )
  end

  defp frame(raw) do
    case Regex.run(~r/^(.*?)@(.+?)$/, raw) do
      [_, name, rest] ->
        regex = ~r/>\s*(?:eval|Function)(?:\s+|:)(.+)$/

        make(
          raw,
          String.trim(name),
          extract(String.trim(rest), regex),
          Regex.match?(regex, rest),
          false
        )

      _ ->
        %{
          "function" => "<unknown>",
          "file" => raw,
          "isEval" => false,
          "isNative" => false,
          "raw" => raw
        }
    end
  end

  defp extract(text, regex) do
    case Regex.run(regex, text) do
      [_, s] -> s
      nil -> text
    end
  end

  defp make(raw, name, loc, eval, native) do
    loc = String.trim(loc)

    {file, coords} =
      case Regex.run(~r/^(.*?):(\d+)(?::(\d+))?$/, loc) do
        [_, file | numbers] ->
          {file,
           Enum.zip(~w(line column), numbers)
           |> Map.new(fn {k, v} -> {k, String.to_integer(v)} end)}

        nil ->
          {loc, %{}}
      end

    Map.merge(coords, %{
      "function" => if(name == "", do: "<anonymous>", else: name),
      "file" => file,
      "raw" => raw,
      "isEval" => eval,
      "isNative" => native or file == "native" or String.starts_with?(file, "node:")
    })
  end

  def normalize(frame, opts \\ %{})
  def normalize(%{"isEval" => true}, _), do: %{"function" => "<eval>", "file" => "<eval>"}

  def normalize(frame, opts) do
    name =
      frame["function"]
      |> String.trim()
      |> String.replace(@alias_suffix, "")
      |> String.replace(~r/^(?:Object|Module)\.(?=\S)/, "")

    path = if name == "<unknown>", do: frame["raw"], else: frame["file"]

    file =
      path
      |> String.replace_prefix("file://", "")
      |> String.replace("\\", "/")
      |> String.replace(~r|^[A-Za-z]:/|, "/")
      |> String.replace(~r{^/(?:private/)?var/folders/[^/]+/[^/]+/T/}, "/tmp/")
      |> anchor()
      |> String.replace(~r/\.[a-f0-9]{6,32}(\.[a-z]+)$/i, "\\1")
      |> String.replace(~r/-[a-f0-9]{6,32}(\.[a-z]+)$/i, "\\1")
      |> String.replace(~r/\?.*$/, "")
      |> String.replace(~r{(@[a-z0-9-]+/[a-z0-9-]+|[a-z0-9-]+)@[\w.+-]+/}i, "\\1/")

    %{
      "function" => if(name == "", do: "<anonymous>", else: name),
      "file" => Enum.reduce(opts["pathNormalizers"] || [], file, fn f, x -> f.(x) end)
    }
  end

  defp anchor(file) do
    Enum.find_value(~w(node_modules src dist lib build app), file, fn dir ->
      marker = "/" <> dir <> "/"
      if String.contains?(file, marker), do: dir <> "/" <> List.last(String.split(file, marker))
    end)
  end

  def fingerprint(input, opts \\ %{}) do
    fields =
      for {key, true} <- [
            {"type", Map.get(opts, "includeType", true)},
            {"message", opts["includeMessage"]}
          ],
          input[key] not in [nil, ""],
          do: key <> ":" <> input[key]

    n = trunc(opts["topFrames"] || 5)
    frames = parse(input["stack"])

    lines =
      case Enum.take(frames, if(n < 0, do: max(0, length(frames) + n), else: n)) do
        [] ->
          ["bare:#{input["type"]}:#{input["message"]}"]

        list ->
          Enum.map(list, fn frame ->
            obj = normalize(frame, opts)
            "frame:#{obj["function"]}|#{obj["file"]}"
          end)
      end

    :crypto.hash(:sha, Enum.join(fields ++ lines, "\n")) |> Base.encode16(case: :lower)
  end

  def group(errors, opts \\ %{}) do
    errors
    |> Enum.with_index()
    |> Enum.group_by(fn {e, _} -> fingerprint(e, opts) end)
    |> Enum.sort_by(fn {_, rows} -> {-length(rows), elem(hd(rows), 1)} end)
    |> Enum.map(fn {fp, rows} ->
      %{"fingerprint" => fp, "sampleError" => elem(hd(rows), 0), "count" => length(rows)}
    end)
  end
end
