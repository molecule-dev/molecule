defmodule Molecule.AiClassification.LLM do
  @behaviour Molecule.AiClassification
  alias Molecule.AI
  def name, do: "llm"
  @impl true
  def classify(_, p) do
    labels = p["labels"]

    unless is_list(labels) and labels != [],
      do:
        raise(
          ArgumentError,
          "classify() requires a non-empty `labels` array of candidate labels."
        )

    provider = p["provider"]

    {mod, ref} =
      if provider in [nil, ""],
        do: AI.provider!(),
        else:
          AI.by_name(provider) ||
            raise(
              ArgumentError,
              "AI provider \"#{provider}\" is not bonded. Bond it before classifying."
            )

    system =
      [
        "You are a strict text classifier.",
        "Classify the text against ONLY the provided candidate labels — never invent new labels.",
        if(p["multiLabel"],
          do: "Multiple labels may apply; score each label independently.",
          else: "Exactly one label best applies; give the single best label the highest score."
        ),
        if(p["instructions"] not in [nil, ""], do: "Additional guidance: " <> p["instructions"]),
        ~s|Respond with ONLY a JSON object of the form {"scores": {"<label>": <number between 0 and 1>, ...}} that includes EVERY candidate label. No preamble, no explanation, no code fences.|
      ]
      |> Enum.reject(&is_nil/1)
      |> Enum.join("\n")

    prompt = "Candidate labels: #{Jason.encode!(labels)}\n\nText to classify:\n#{p["text"]}"

    params = %{
      messages: [%{role: "user", content: prompt}],
      system: system,
      temperature: 0,
      stream: false
    }

    params =
      for k <- [:model, :signal],
          Map.has_key?(p, to_string(k)),
          into: params,
          do: {k, p[to_string(k)]}

    {raw, usage} =
      Enum.reduce(mod.chat(ref, params), {"", nil}, fn
        %{type: "text", content: text}, {s, u} -> {s <> text, u}
        %{type: "done"} = e, {s, _} -> {s, e[:usage]}
        %{type: "error"}, _ -> raise "The AI provider returned an error"
        _, acc -> acc
      end)

    values = parse(raw)

    scores =
      Enum.map(labels, fn label ->
        %{"label" => label, "score" => max(0, min(1, number(values[label])))}
      end)
      |> Enum.sort_by(& &1["score"], :desc)

    result = %{"labels" => scores, "top" => hd(scores)["label"]}
    if usage, do: Map.put(result, "usage", usage), else: result
  end

  defp parse(raw) do
    body =
      case Regex.run(~r/\x60{3}(?:json)?\s*([\s\S]*?)\x60{3}/i, raw) do
        [_, part] when part != "" -> part
        _ -> raw
      end

    {pos, _} = :binary.match(body, "{")

    {%{"scores" => scores}, _, _} =
      :json.decode(binary_part(body, pos, byte_size(body) - pos), :ok, %{})

    true = is_map(scores)
    scores
  rescue
    _ ->
      raise "AI classification could not parse a JSON scores object from the model output: [redacted]"
  end

  defp number(n) when is_number(n), do: n
  defp number(true), do: 1
  defp number([x]), do: number(x)

  defp number(s) when is_binary(s) do
    s = String.trim(s)

    case Float.parse(if(String.starts_with?(s, "."), do: "0" <> s, else: s)) do
      {n, ""} -> n
      _ -> 0
    end
  end

  defp number(_), do: 0
end

defmodule Molecule.AiTranslation.LLM do
  use Agent
  @behaviour Molecule.AiTranslation
  alias Molecule.AiTranslation.Protection
  alias Molecule.Hosted.AI, as: Text
  @external_resource Path.expand("../priv/llm-languages.json", __DIR__)
  @languages @external_resource |> File.read!() |> Jason.decode!()
  @names Map.new(@languages, &{String.downcase(&1["language"]), &1["name"]})
  def name, do: "llm"
  def start_link(opts), do: Agent.start_link(fn -> {opts, 0} end, Keyword.take(opts, [:name]))
  @impl true
  def get_supported_languages(_, _), do: @languages
  @impl true
  def get_usage(pid),
    do: %{"characterCount" => Agent.get(pid, &elem(&1, 1)), "characterLimit" => :infinity}

  defp language(code), do: Map.get(@names, String.downcase(code), code)
  @impl true
  def translate(pid, p) do
    opts = Agent.get(pid, &elem(&1, 0))
    texts = List.wrap(p["text"])

    from =
      if p["sourceLang"] in [nil, ""],
        do: "the source language (detect it)",
        else: language(p["sourceLang"])

    target = p["targetLang"]

    system =
      [
        "You are a professional software localizer. Translate every string from #{from} into #{language(target)} (language code \"#{target}\").",
        ~s|The input is a JSON object {"strings": [...]}. Answer with ONLY a JSON object {"translations": [...]} holding exactly one translation per input string, in the same order — no commentary, no code fences.|,
        "Rules:",
        "- Tokens like ⟦0⟧ are placeholders for values filled in later. Copy each one exactly, once. You may move a token to where the grammar of the target language needs it. Never translate, renumber, drop or add a token.",
        "- Keep literal escape sequences such as \\n exactly as written, and keep any leading or trailing spaces.",
        "- These are short user-interface texts: buttons, labels, messages. Use the wording a native app in that language would use, and match the tone and length of the source.",
        "- Keep product names, brand names, code, file names and URLs unchanged.",
        "- If a string is already in the target language, or cannot be translated (a number, a symbol), return it unchanged.",
        if(p["context"] not in [nil, ""], do: "Context about these texts: " <> p["context"]),
        opts[:instructions]
      ]
      |> Enum.reject(&(&1 in [nil, ""]))
      |> Enum.join("\n")

    rows =
      texts
      |> Enum.map(&Protection.mask(&1, :llm, p["protect"] || [], true))
      |> Enum.with_index()
      |> Enum.chunk_every(max(1, opts[:batch_size] || 40))
      |> Enum.flat_map(&batch(&1, opts, system))
      |> Enum.sort()

    units = Enum.sum(Enum.map(texts, &Text.units/1))
    Agent.update(pid, fn {opts, n} -> {opts, n + units} end)

    %{
      "translations" =>
        for(
          {_, text} <- rows,
          do: %{"text" => text, "detectedSourceLang" => p["sourceLang"] || ""}
        )
    }
  end

  defp unmask(text, orig),
    do:
      Regex.replace(~r/⟦(\d+)⟧/u, text, fn match, i ->
        Map.get(orig, String.to_integer(i), match)
      end)

  defp valid?(nil, _), do: false

  defp valid?(text, orig) do
    ids = Regex.scan(~r/⟦(\d+)⟧/u, text) |> Enum.map(fn [_, id] -> String.to_integer(id) end)
    Enum.sort(ids) == Enum.sort(Map.keys(orig))
  end

  defp batch([], _, _), do: []

  defp batch(rows, opts, system) do
    results = ask(rows, opts, system)

    {ok, bad} =
      Enum.zip(rows, results)
      |> Enum.split_with(fn {{{_, orig}, _}, text} -> valid?(text, orig) end)

    good = for {{{_, orig}, i}, text} <- ok, do: {i, unmask(text, orig)}

    cond do
      bad == [] ->
        good

      length(rows) == 1 ->
        [{{{masked, orig}, i}, text}] = bad
        retry = hd(ask(rows, opts, system))
        [{i, if(retry || text, do: unmask(retry || text, orig), else: masked)}]

      true ->
        {first, last} = Enum.map(bad, &elem(&1, 0)) |> Enum.split(div(length(bad) + 1, 2))
        good ++ batch(first, opts, system) ++ batch(last, opts, system)
    end
  end

  defp ask(rows, opts, system) do
    {mod, ref} = opts[:ai] || Molecule.AI.provider!()
    strings = for {{text, _}, _} <- rows, do: text

    params =
      %{
        system: system,
        messages: [%{role: "user", content: Jason.encode!(%{strings: strings})}],
        maxTokens: max(1024, Text.units(Enum.join(strings)) * 4)
      }
      |> Map.merge(Map.new(Keyword.take(opts, [:model, :temperature])))

    raw =
      Enum.reduce(mod.chat(ref, params), "", fn
        %{type: "text", content: t}, s ->
          s <> t

        %{type: "error"} = e, _ ->
          Text.fail(nil, e[:errorKey], "Translation model error: #{e[:message]}")

        _, s ->
          s
      end)

    with [object] <- Regex.run(~r/\{.*\}/s, raw),
         {:ok, %{"translations" => list}} when is_list(list) and length(list) == length(rows) <-
           Jason.decode(object),
         true <- Enum.all?(list, &is_binary/1) do
      list
    else
      _ -> List.duplicate(nil, length(rows))
    end
  end
end
