defmodule Molecule.AiSummarization.LLM do
  @behaviour Molecule.AiSummarization
  alias Molecule.AI

  @function_words ~w(a an the and or but nor of to in on at by for with from into onto as than that which who whose whom is are was were be been its their his her our your my each every this these those so if then)
  @end_mark ~r/[.!?]["')\]”’]*$/u
  def name, do: "llm"
  def count_words(text), do: length(String.split(text, ~r/\s+/u, trim: true))

  def clean_summary(raw) do
    raw
    |> String.replace(~r|<think(?:ing)?>[\s\S]*?</think(?:ing)?>|iu, "")
    |> String.replace(~r/\s+/u, " ")
    |> String.trim()
    |> String.replace(~r/^(?:\*\*)?(?:tl;?\s?dr|summary)(?:\*\*)?\s*[:\-–—]\s*/iu, "")
    |> String.replace(~r/^(\*\*|__|["“'‘])+|(\*\*|__|["”'’])+$/u, "")
    |> String.replace(~r/\x60([^\x60]*)\x60/, "\\1")
    |> String.replace(~r/\*\*([^*]+)\*\*/, "\\1")
    |> String.replace(~r/__([^_]+)__/, "\\1")
    |> String.replace(~r/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/u, "\\1\\2")
    |> String.replace(~r/\[([^\]]+)\]\([^)]*\)/, "\\1")
    |> String.replace("`", "")
    |> String.trim()
  end

  def first_sentences(text, n) do
    Regex.split(~r/([.!?]["')\]”’]*)\s+(?=["'(“‘]?[A-Z0-9])/u, text,
      include_captures: true,
      trim: false
    )
    |> Enum.chunk_every(2)
    |> Enum.map(&(Enum.join(&1) |> String.trim_trailing()))
    |> Enum.take_while(&Regex.match?(@end_mark, &1))
    |> Enum.take(max(n, 0))
    |> Enum.join(" ")
  end

  def meets_cap(text, limit \\ nil) do
    last =
      text
      |> String.replace(~r/[.!?"')\]”’]+$/u, "")
      |> String.split(~r/\s+/u)
      |> List.last()
      |> String.downcase()

    Regex.match?(@end_mark, text) and (limit in [nil, 0] or count_words(text) <= limit) and
      last != "" and last not in @function_words
  end

  defp resolve(opts, p) do
    case opts[:ai_provider] do
      {_, _} = provider ->
        provider

      name ->
        named = p["provider"] || name

        if named in [nil, ""],
          do: AI.provider!(),
          else:
            AI.by_name(named) ||
              raise(
                ArgumentError,
                "AI provider \"#{named}\" is not bonded. Bond it before summarizing."
              )
    end
  end

  defp complete({mod, ref}, params) do
    Enum.reduce(mod.chat(ref, params), {"", nil}, fn
      %{type: "text", content: text}, {s, u} -> {s <> text, u}
      %{type: "done"} = e, {s, _} -> {s, e[:usage]}
      %{type: "error"} = e, _ -> raise "AI summarization failed: #{e[:message]}"
      _, acc -> acc
    end)
  end

  defp usage(a, nil), do: a
  defp usage(nil, b), do: b

  defp usage(a, b),
    do: %{
      a
      | inputTokens: a.inputTokens + b.inputTokens,
        outputTokens: a.outputTokens + b.outputTokens
    }

  defp result(s, u, extra) do
    r = Map.put(extra, "summary", s)
    if u, do: Map.put(r, "usage", u), else: r
  end

  defp focus(p), do: if(p["focus"] not in [nil, ""], do: "Focus on: " <> p["focus"])
  defp lines(list), do: Enum.reject(list, &is_nil/1) |> Enum.join("\n")
  @impl true
  def summarize(opts, p) do
    ai = resolve(opts, p)
    n = p["sentences"] || if(p["format"] == "tldr", do: 1)
    params = %{messages: [%{role: "user", content: p["text"]}], stream: false}

    params =
      if model = p["model"] || opts[:model], do: Map.put(params, :model, model), else: params

    params = if p["signal"], do: Map.put(params, :signal, p["signal"]), else: params

    if p["maxWords"] in [nil, 0] and n in [nil, 0] do
      shape =
        case p["format"] do
          "bullets" -> "a concise bulleted list"
          "tldr" -> "a single-sentence TL;DR"
          _ -> "a concise paragraph"
        end

      len = p["maxLength"]

      system =
        lines([
          "You are an expert summarizer. Produce #{shape} summary of the user's text.",
          if(is_number(len) and len > 0, do: "Keep it to roughly #{len} words max."),
          focus(p),
          "Return only the summary, with no preamble, labels, or commentary."
        ])

      {text, u} = complete(ai, Map.put(params, :system, system))
      result(String.trim(text), u, %{})
    else
      capped(ai, params, p, n || 1)
    end
  end

  defp capped(ai, params, p, n) do
    cap = if p["maxWords"] != 0, do: p["maxWords"]
    attempts = max(1, p["attempts"] || 3)
    shape = if n == 1, do: "one sentence", else: "at most #{n} sentences"

    words =
      if cap, do: " of about #{max(5, round(cap * 0.7))} words (never more than #{cap})", else: ""

    system =
      lines([
        "Summarize the user's text in #{shape}#{words}, stating what the text does or says.",
        focus(p),
        "Reply with the summary only: no preamble, no label, no quotes, no markdown."
      ])

    params = Map.merge(params, %{system: system, maxTokens: max(2048, (cap || 60) * 16)})
    limit = if cap, do: " of at most #{cap} words", else: ""

    Enum.reduce_while(1..attempts, {params, [], nil}, fn i, {params, previous, u} ->
      {text, next} = complete(ai, params)
      u = usage(u, next)
      clean = clean_summary(text)
      kept = first_sentences(clean, n)
      candidates = if kept == "", do: previous, else: previous ++ [kept]

      cond do
        meets_cap(kept, cap) ->
          {:halt, result(kept, u, %{"withinCap" => true, "attempts" => i})}

        i == attempts ->
          one = Enum.map(candidates, &first_sentences(&1, 1)) |> Enum.find(&meets_cap(&1, cap))

          best =
            one ||
              Enum.min_by(candidates, &count_words/1, fn ->
                raise "The AI provider returned no usable summary after #{attempts} attempts."
              end)

          {:halt, result(best, u, %{"withinCap" => not is_nil(one), "attempts" => i})}

        true ->
          retry =
            if kept == "",
              do: "Reply with the summary only, as #{shape}#{limit}.",
              else:
                "That is #{count_words(kept)} words. Rewrite it as #{shape}#{limit}, ending with a full stop. Reply with the summary only."

          messages =
            params.messages ++
              [
                %{role: "assistant", content: if(clean == "", do: "(no answer)", else: clean)},
                %{role: "user", content: retry}
              ]

          {:cont, {%{params | messages: messages}, candidates, u}}
      end
    end)
  end
end

defmodule Molecule.AiSummarization.FileCache do
  use Agent

  def start_link(opts) do
    path = Keyword.fetch!(opts, :file)

    Agent.start_link(
      fn ->
        entries =
          with {:ok, raw} <- File.read(path),
               {:ok, %{"entries" => rows}} when is_map(rows) <- Jason.decode(raw),
               do: rows,
               else: (_ -> %{})

        {path, entries}
      end,
      Keyword.take(opts, [:name])
    )
  end

  def summary_key(p) do
    text = p["text"] |> String.replace(~r/\s+/u, " ") |> String.trim()
    values = [text | Enum.map(~w(maxWords sentences maxLength format focus model), &p[&1])]
    :crypto.hash(:sha256, Jason.encode!(values)) |> Base.encode16(case: :lower)
  end

  def entries(pid), do: Agent.get(pid, &elem(&1, 1))
  def get(pid, key), do: Agent.get(pid, fn {_, rows} -> rows[key] end)

  def set(pid, key, row),
    do: Agent.update(pid, fn {path, rows} -> {path, Map.put(rows, key, row)} end)

  def save(pid) do
    Agent.get(pid, fn {path, rows} ->
      File.mkdir_p!(Path.dirname(path))
      temp = path <> "." <> Ecto.UUID.generate()

      File.write!(temp, Jason.encode!(%{version: 1, entries: rows}, pretty: true) <> "\n", [
        :exclusive
      ])

      File.rename!(temp, path)
    end)
  end

  def summarize_cached(pid, input, provider \\ nil) do
    key = summary_key(input)

    if hit = get(pid, key) do
      Map.merge(hit, %{"key" => key, "cached" => true})
    else
      {mod, ref} = provider || Molecule.AiSummarization.provider!()
      data = mod.summarize(ref, input)

      if data["withinCap"] != false and data["summary"] not in [nil, ""],
        do: set(pid, key, Map.take(data, ~w(summary withinCap)))

      Map.merge(data, %{"key" => key, "cached" => false})
    end
  end
end
