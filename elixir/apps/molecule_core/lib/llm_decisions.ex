defmodule Molecule.AiDecisions.LLM do
  @behaviour Molecule.AiDecisions
  alias Molecule.AiDecisions.SystemOne

  @system """
  You answer typed questions about a piece of state with calibrated probabilities.
  Use ONLY the given option keys and level indexes. Probabilities within one question sum to 1.
  Respond with ONLY one JSON object mapping every question id to its answer object. No prose, no code fences.
  """
  def name, do: "llm"
  @impl true
  def decide(opts, input) do
    questions = input["questions"]

    if is_nil(input["state"]),
      do: raise(ArgumentError, "ai-decisions: decide() requires a `state`")

    unless is_map(questions) and map_size(questions) > 0,
      do: raise(ArgumentError, "ai-decisions: decide() requires at least one question")

    {module, config} =
      case opts[:ai_provider] do
        nil ->
          Molecule.AI.provider!()

        name when is_binary(name) ->
          Molecule.AI.by_name(name) ||
            raise(ArgumentError, "ai-decisions-llm: AI provider \"#{name}\" is not bonded")

        provider ->
          provider
      end

    params = %{
      model: input["model"] || opts[:model],
      stream: false,
      system: String.trim(@system),
      messages: [%{role: "user", content: prompt(input)}]
    }

    params =
      if opts[:temperature], do: Map.put(params, :temperature, opts[:temperature]), else: params

    {parts, usage} =
      Enum.reduce(module.chat(config, params), {[], nil}, fn
        %{type: "text", content: text}, {parts, u} -> {[text | parts], u}
        %{type: "done"} = event, {parts, _} -> {parts, event[:usage]}
        %{type: "error", message: msg}, _ -> raise ArgumentError, msg
        _, acc -> acc
      end)

    text = parts |> Enum.reverse() |> IO.iodata_to_binary()

    parsed =
      case Jason.decode(extract_json_object(text) || "") do
        {:ok, data} ->
          data

        _ ->
          raise ArgumentError,
                "ai-decisions-llm: could not parse a JSON answer object from the model output: #{String.slice(text, 0, 200)}"
      end

    answers =
      Map.new(questions, fn {id, q} ->
        unless is_map(parsed[id]),
          do:
            raise(
              ArgumentError,
              "ai-decisions-llm: the model returned no answer for question \"#{id}\""
            )

        {id, normalize(id, q, parsed[id])}
      end)

    result = SystemOne.decode(questions, %{"answers" => answers}, input["minConfidence"])

    if usage,
      do:
        Map.put(result, "usage", %{
          "inputTokens" => usage.inputTokens,
          "outputTokens" => usage.outputTokens
        }),
      else: result
  end

  def extract_json_object(text) do
    source =
      case Regex.run(~r/```(?:json)?\s*([\s\S]*?)```/i, text) do
        [_, body] when body != "" -> body
        _ -> text
      end

    case :binary.split(source, "{") do
      [_, rest] -> scan(rest, 1, false, "{")
      _ -> nil
    end
  end

  defp scan("", _, _, _), do: nil
  defp scan(<<?\\, c, rest::binary>>, d, true, s), do: scan(rest, d, true, <<s::binary, ?\\, c>>)
  defp scan(<<?", rest::binary>>, d, b, s), do: scan(rest, d, !b, <<s::binary, ?">>)
  defp scan(<<?}, _::binary>>, 1, false, s), do: s <> "}"
  defp scan(<<?}, rest::binary>>, d, false, s), do: scan(rest, d - 1, false, s <> "}")
  defp scan(<<?{, rest::binary>>, d, false, s), do: scan(rest, d + 1, false, s <> "{")
  defp scan(<<c, rest::binary>>, d, b, s), do: scan(rest, d, b, <<s::binary, c>>)

  defp prompt(input) do
    state = if is_binary(input["state"]), do: input["state"], else: Jason.encode!(input["state"])
    images = input["images"] || []

    note =
      if images == [],
        do: [],
        else: ["", "The #{length(images)} attached image(s) are part of the state."]

    user =
      Enum.join(
        ["State:", state] ++
          note ++ ["", "Questions:"] ++ Enum.map(input["questions"], &describe/1),
        "\n"
      )

    if images == [],
      do: user,
      else:
        Enum.map(images, &%{type: "image", mediaType: &1["mimeType"], data: &1["data"]}) ++
          [%{type: "text", text: user}]
  end

  defp describe({id, q}) do
    content =
      case q["type"] do
        "choice" ->
          options =
            Enum.map_join(q["criteria"], "\n", fn {k, v} -> "    - #{Jason.encode!(k)}: #{v}" end)

          "(pick exactly one option): #{q["instructions"]}\n  Options:\n#{options}\n  Answer: {\"probabilities\": {<every option key>: <0..1>}}"

        "score" ->
          levels = Enum.with_index(q["criteria"], fn v, i -> "    #{i}: #{v}" end)

          "(rate on an ordered scale, lowest first): #{q["instructions"]}\n  Levels:\n#{Enum.join(levels, "\n")}\n  Answer: {\"probabilities\": [<one 0..1 per level, in order>]}"

        _ ->
          suffix =
            for k <- ["yes", "no"],
                v = get_in(q, ["criteria", k]),
                v != "",
                into: "",
                do: " #{String.capitalize(k)} means: #{v}."

          "(how likely is this statement true): #{q["instructions"]}#{suffix}\n  Answer: {\"probability\": <0..1>}"
      end

    "- #{Jason.encode!(id)} " <> content
  end

  defp normalize(id, %{"type" => "yesNo"}, answer) do
    unless Map.has_key?(answer, "probability"),
      do:
        raise(
          ArgumentError,
          "ai-decisions-llm: the model's answer to \"#{id}\" has no probability"
        )

    %{"noul" => number(answer["probability"])}
  end

  defp normalize(_, q, answer) do
    entries =
      case q["type"] do
        "choice" ->
          Map.new(q["criteria"], fn {key, _} ->
            {key, number(get_in(answer, ["probabilities", key]))}
          end)

        "score" ->
          values = if is_list(answer["probabilities"]), do: answer["probabilities"], else: []

          q["criteria"]
          |> Enum.with_index(fn _, i -> {to_string(i), number(Enum.at(values, i))} end)
          |> Map.new()
      end

    total = Enum.sum(Map.values(entries))

    %{
      "probabilities" =>
        Map.new(entries, fn {k, v} ->
          {k, if(total > 0, do: v / total, else: 1 / map_size(entries))}
        end)
    }
  end

  defp number(v) when is_number(v), do: min(1, max(0, v))
  defp number(true), do: 1

  defp number(v) when is_binary(v) do
    case Float.parse(String.trim(v)) do
      {n, ""} -> number(n)
      _ -> 0
    end
  end

  defp number(_), do: 0
end
