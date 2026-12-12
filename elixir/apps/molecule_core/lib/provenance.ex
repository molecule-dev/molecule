defmodule Molecule.TextProvenance.Overlap do
  @moduledoc "Paragraph attribution by word trigrams, excluding matching user text."
  @behaviour Molecule.TextProvenance

  def words(text) do
    plain =
      text
      |> String.normalize(:nfkc)
      |> String.replace(~r/!?\[([^\]]*)\]\([^)]*\)/u, "\\1")
      |> String.replace(~r{https?://\S+}u, " ")
      |> String.downcase()

    Regex.scan(~r/[\p{L}\p{N}]+/u, plain) |> List.flatten()
  end

  def shingles(tokens, size \\ 3) when size > 0,
    do: tokens |> Enum.chunk_every(size, 1, :discard) |> Enum.map(&Enum.join(&1, " "))

  @impl true
  def attribute(_, input) do
    sessions = input["sessions"]
    index = index(sessions)
    minimum = get_in(input, ["options", "minAiShare"]) || 0.5

    paragraphs =
      Enum.with_index(input["paragraphs"], fn text, i ->
        paragraph(i, words(text), index, minimum)
      end)

    total = Enum.sum(Enum.map(paragraphs, & &1.words))
    ai = Enum.sum(for p <- paragraphs, p.origin == "ai", do: p.words)
    prompts = for p <- paragraphs, p[:prompt] not in [nil, ""], uniq: true, do: p.prompt

    %{
      paragraphs: paragraphs,
      words: total,
      aiWords: ai,
      aiShare: if(total == 0, do: 0, else: ai / total),
      prompts: prompts
    }
  end

  defp index(sessions) do
    initial = %{user: MapSet.new(), ai: %{}, meta: %{}, texts: []}

    Enum.reduce(Enum.with_index(sessions), initial, fn {session, si}, index ->
      {idx, _} =
        Enum.reduce(Enum.with_index(session["turns"]), {index, nil}, fn {turn, ti},
                                                                        {idx, prompt} ->
          if turn["role"] == "user" do
            {insert(idx, nil, turn["text"]), turn["text"]}
          else
            source = {si, ti}

            metadata =
              %{
                prompt: prompt,
                model: turn["model"] || session["model"],
                source: %{session: si, turn: ti}
              }
              |> Map.reject(fn {_, v} -> is_nil(v) end)

            texts = [turn["text"] | Enum.map(turn["files"] || [], & &1["text"])]
            idx = put_in(idx, [:meta, source], metadata)
            {Enum.reduce(texts, idx, &insert(&2, source, &1)), prompt}
          end
        end)

      idx
    end)
  end

  defp insert(idx, source, text) do
    tokens = words(text)
    idx = %{idx | texts: [{source, " " <> Enum.join(tokens, " ") <> " "} | idx.texts]}

    if source do
      ai =
        Enum.reduce(shingles(tokens), idx.ai, fn sh, m ->
          Map.update(m, sh, MapSet.new([source]), &MapSet.put(&1, source))
        end)

      %{idx | ai: ai}
    else
      %{idx | user: Enum.into(shingles(tokens), idx.user)}
    end
  end

  defp paragraph(i, tokens, idx, minimum) do
    n = length(tokens)
    {ai, votes} = matches(tokens, idx, n)
    base = %{index: i, origin: "human", words: n, aiWords: ai}

    if map_size(votes) > 0 and ai / n >= minimum do
      {best, _} = Enum.max_by(votes, fn {source, count} -> {count, source} end)
      Map.merge(%{base | origin: "ai"}, idx.meta[best])
    else
      base
    end
  end

  defp matches(_, _, 0), do: {0, %{}}

  defp matches(tokens, idx, n) when n < 3 do
    phrase = " " <> Enum.join(tokens, " ") <> " "
    hits = for {src, text} <- idx.texts, String.contains?(text, phrase), do: src
    if hits == [] or nil in hits, do: {0, %{}}, else: {n, Enum.frequencies(hits)}
  end

  defp matches(tokens, idx, _) do
    {ai, user, votes} =
      Enum.reduce(Enum.with_index(shingles(tokens)), {MapSet.new(), MapSet.new(), %{}}, fn {sh, i},
                                                                                           {ai,
                                                                                            user,
                                                                                            votes} ->
        sources = idx.ai[sh]
        span = i..(i + 2)
        ai = if sources, do: Enum.into(span, ai), else: ai
        user = if MapSet.member?(idx.user, sh), do: Enum.into(span, user), else: user

        votes =
          Enum.reduce(sources || [], votes, &Map.update(&2, &1, 1, fn count -> count + 1 end))

        {ai, user, votes}
      end)

    {MapSet.size(MapSet.difference(ai, user)), votes}
  end
end
