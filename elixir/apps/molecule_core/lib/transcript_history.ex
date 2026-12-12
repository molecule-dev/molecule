defmodule Molecule.AgentTranscript.Aider do
  @behaviour Molecule.AgentTranscript
  import Molecule.AgentTranscript.Turns
  @header ~r/^# aider chat started at (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\s*$/m
  def format, do: "aider"
  def label, do: "Aider"
  def detect(_, input), do: Regex.match?(@header, input["text"])
  def edit_blocks_of(text), do: blocks(String.split(text, "\n"), [], [])
  defp blocks([], _, out), do: Enum.reverse(out)

  defp blocks([line | rest], prev, out) do
    if text(line) == "<<<<<<< SEARCH" do
      path =
        Enum.find_value(prev, fn l ->
          t = text(l)

          if t != "" and !String.starts_with?(t, "```"),
            do: String.replace(t, ~r/^[*`#\s]+|[*`:\s]+$/, "")
        end)

      {search, tail} = Enum.split_while(rest, &(text(&1) != "======="))
      {replacement, tail} = Enum.split_while(Enum.drop(tail, 1), &(text(&1) != ">>>>>>> REPLACE"))

      entry = %{
        path: path,
        search: Enum.join(search, "\n"),
        replace: Enum.join(replacement, "\n")
      }

      blocks(Enum.drop(tail, 1), [], if(path in [nil, ""], do: out, else: [entry | out]))
    else
      blocks(rest, [line | Enum.take(prev, 2)], out)
    end
  end

  defp whole([first, next | rest], path) do
    with true <- text(first) == path, [fence] <- Regex.run(~r/^`{3,}/, text(next)) do
      Enum.take_while(rest, &(text(&1) != fence)) |> Enum.join("\n")
    else
      _ -> whole([next | rest], path)
    end
  end

  defp whole(_, _), do: nil

  defp attach([%{role: "assistant"} = turn | rest], paths) do
    blocks = edit_blocks_of(turn.text)

    files =
      Enum.flat_map(Enum.reverse(paths), fn path ->
        own =
          Enum.filter(
            blocks,
            &(&1.path == path or String.ends_with?(&1.path, "/" <> path) or
                String.ends_with?(path, "/" <> &1.path))
          )

        if own == [] do
          if content = whole(String.split(turn.text, "\n"), path),
            do: [file(path, "create", content)],
            else: [file(path, "edit", "", false)]
        else
          Enum.map(
            own,
            &file(path, if(text(&1.search) == "", do: "create", else: "edit"), &1.replace)
          )
        end
      end)

    [%{turn | files: files} | rest]
  end

  defp attach(turns, _), do: turns

  defp line(line) do
    cond do
      m = Regex.run(~r/^#### (.*?)  $/, line) -> {:user, List.last(m)}
      m = Regex.run(~r/^>(?: (.*?))?  $/, line) -> {:tool, List.first(tl(m)) || ""}
      true -> {:assistant, line}
    end
  end

  defp segment(lines, models) do
    {turns, models, paths} =
      lines
      |> Enum.map(&line/1)
      |> Enum.chunk_by(&elem(&1, 0))
      |> Enum.reduce({[], models, []}, fn group, {turns, models, paths} = acc ->
        parts = Enum.map(group, &elem(&1, 1))
        t = text(Enum.join(parts, "\n"))

        case elem(hd(group), 0) do
          :tool ->
            Enum.reduce(parts, acc, fn l, {a, b, c} = state ->
              cond do
                m = Regex.run(~r/^(?:Main model|Model): (\S+) with /, l) ->
                  {a, [List.last(m) | b], c}

                String.starts_with?(l, "Applied edit to ") and
                    match?([%{role: "assistant"} | _], a) ->
                  {a, b, [text(String.replace_prefix(l, "Applied edit to ", "")) | c]}

                true ->
                  state
              end
            end)

          :user ->
            if t in ["", "<blank>"] or String.starts_with?(t, "/"),
              do: acc,
              else: {user(attach(turns, paths), t, nil), models, []}

          :assistant ->
            if t == "",
              do: acc,
              else:
                {reply(
                   turns,
                   t,
                   nil,
                   [],
                   if(match?([%{role: "assistant"} | _], turns),
                     do: nil,
                     else: List.first(models)
                   )
                 ), models, paths}
        end
      end)

    {Enum.reverse(attach(turns, paths)), models}
  end

  def read(opts, input) do
    unless detect(opts, input),
      do:
        raise(
          ArgumentError,
          "Not an Aider transcript#{Molecule.AgentTranscript.Markdown.suffix(input)}: expected a .aider.chat.history.md file."
        )

    s = String.replace(input["text"], ~r/\r\n?/, "\n")
    [_, day, time] = Regex.run(@header, s)

    {segments, models} =
      Regex.split(@header, s)
      |> tl()
      |> Enum.map_reduce([], fn seg, models -> segment(String.split(seg, "\n"), models) end)

    compact(%{
      format: format(),
      harness: label(),
      startedAt: day <> "T" <> time,
      turns: List.flatten(segments),
      model: if(length(Enum.uniq(models)) == 1, do: hd(models))
    })
  end
end

defmodule Molecule.AgentTranscript.ClaudeCode do
  @moduledoc "Offline text and JSONL export reader. No model or network access."
  @behaviour Molecule.AgentTranscript
  import Molecule.AgentTranscript.Turns

  @injected ~r/^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|bash-input|bash-stdout|bash-stderr)>/
  def format, do: "claude-code"
  def label, do: "Claude Code"

  defp jsonl?(s) do
    String.split(s, "\n")
    |> Enum.reject(&(text(&1) == ""))
    |> Enum.take(21)
    |> Enum.reduce_while(false, fn line, _ ->
      case decode(line) do
        m when is_map(m) ->
          if m["type"] in ["user", "assistant"] && m["message"] && (m["sessionId"] || m["uuid"]),
            do: {:halt, true},
            else: {:cont, false}

        _ ->
          {:halt, false}
      end
    end)
  end

  def detect(_, %{"text" => s}),
    do:
      jsonl?(s) or Regex.match?(~r/^\s*[▐▛█▜▝▘▀▄▌ ]*Claude Code v\d/mu, String.slice(s, 0, 600)) or
        (Regex.match?(~r/^(?:❯|>) \S/mu, s) and Regex.match?(~r/^(?:●|⏺) \S/mu, s))

  defp writes(%{"type" => "tool_use", "name" => name, "input" => v}) when is_map(v) do
    path = if is_binary(v["file_path"]), do: v["file_path"], else: v["path"]

    cond do
      !is_binary(path) or path == "" ->
        []

      name == "Write" and is_binary(v["content"]) ->
        [file(path, "create", v["content"])]

      name == "Edit" and is_binary(v["new_string"]) ->
        [file(path, "edit", v["new_string"])]

      name == "MultiEdit" and is_list(v["edits"]) ->
        for %{"new_string" => s} <- v["edits"], is_binary(s), do: file(path, "edit", s)

      true ->
        []
    end
  end

  defp writes(_), do: []

  defp session(s) do
    rows =
      for line <- String.split(s, "\n"),
          o = decode(line),
          is_map(o),
          o["type"] in ["user", "assistant"],
          !o["isSidechain"],
          !o["isMeta"],
          do: o

    {turns, models} =
      Enum.reduce(rows, {[], []}, fn o, {acc, models} ->
        ts = o["timestamp"]

        blocks =
          case o["message"]["content"] do
            s when is_binary(s) -> [%{"type" => "text", "text" => s}]
            v -> List.wrap(v)
          end

        strings = for %{"type" => "text", "text" => t} <- blocks, is_binary(t), do: t

        if o["type"] == "user" do
          typed = Enum.reject(strings, &Regex.match?(@injected, &1))

          if typed == [],
            do: {acc, models},
            else:
              {[
                 compact(%{
                   role: "user",
                   timestamp: ts,
                   text: text(Enum.join(typed, "\n\n")),
                   files: []
                 })
                 | acc
               ], models}
        else
          model = o["message"]["model"]

          model =
            if is_binary(model) and model != "" and !String.starts_with?(model, "<"), do: model

          prose = Enum.map(strings, &text/1) |> Enum.reject(&(&1 == "")) |> Enum.join("\n\n")

          {reply(acc, prose, ts, Enum.flat_map(blocks, &writes/1), model),
           if(model, do: Enum.uniq([model | models]), else: models)}
        end
      end)

    compact(%{
      format: format(),
      harness: label(),
      harnessVersion: Enum.find_value(rows, & &1["version"]),
      startedAt: Enum.find_value(rows, & &1["timestamp"]),
      turns: finish(turns),
      model: if(length(models) == 1, do: hd(models))
    })
  end

  defp unwrap(lines) do
    {out, _, _} =
      Enum.reduce(lines, {[], false, false}, fn line, {out, list, active} ->
        raw = String.trim_trailing(line)
        t = text(raw)

        cond do
          t == "" ->
            {out, false, false}

          Regex.match?(~r/^(?:[-*•]|\d+\.) /u, raw) ->
            if list,
              do: {[hd(out) <> "\n" <> raw | tl(out)], true, true},
              else: {[raw | out], true, true}

          list and Regex.match?(~r/^\s+\S/, raw) ->
            {[hd(out) <> " " <> t | tl(out)], true, true}

          active and !list ->
            {[hd(out) <> " " <> t | tl(out)], false, true}

          true ->
            {[t | out], false, true}
        end
      end)

    Enum.reverse(out) |> Enum.join("\n\n")
  end

  defp printed([_, name, path], body) when name in ~w(Write Update Edit MultiEdit) do
    kind = if name == "Write", do: "create", else: "edit"

    {out, complete, _} =
      Enum.reduce(body, {[], true, false}, fn raw, {out, ok, last} = state ->
        cond do
          Regex.match?(~r/…\s*\+?\d+ lines?|ctrl\+o to expand/u, raw) ->
            {out, false, last}

          Regex.match?(~r/^\s*⎿/u, raw) ->
            state

          m = Regex.run(~r/^\s{2,}\d+ ?(.*)$/, raw) ->
            line = String.trim_trailing(List.last(m))

            if String.contains?(line, "No newline at end of file") or
                 (kind == "edit" and !String.starts_with?(line, "+")),
               do: {out, ok, false},
               else:
                 {[
                    if(kind == "edit", do: String.replace_prefix(line, "+", ""), else: line) | out
                  ], ok, true}

          text(raw) != "" and last ->
            {[hd(out) <> text(raw) | tl(out)], ok, true}

          true ->
            state
        end
      end)

    [file(text(path), kind, Enum.join(Enum.reverse(out), "\n"), complete and out != [])]
  end

  defp printed(_, _), do: []

  defp exported(s) do
    lines = String.split(s, ~r/\r\n?|\n/)

    version =
      case Regex.run(~r/Claude Code v([\d.]+)/, Enum.join(Enum.take(lines, 8), "\n")) do
        [_, v] -> v
        _ -> nil
      end

    model =
      Enum.find_value(Enum.take(lines, 6), fn line ->
        l = String.replace(line, ~r/^[\s▐▛█▜▝▘▀▄▌▗▖]+/u, "")

        if String.contains?(l, " · ") and !String.contains?(l, "Claude Code v"),
          do: text(hd(String.split(l, " · ")))
      end)

    turns =
      lines
      |> Enum.chunk_while(
        [],
        fn line, acc ->
          if Regex.match?(~r/^(?:❯|>|●|⏺|✻ )/u, line),
            do: {:cont, Enum.reverse(acc), [line]},
            else: {:cont, [line | acc]}
        end,
        fn acc -> {:cont, Enum.reverse(acc), []} end
      )
      |> Enum.drop(1)
      |> Enum.reduce([], fn [first | body], acc ->
        head = String.replace(first, ~r/^. ?/u, "")
        strip = fn lines -> Enum.map(lines, &String.replace(&1, ~r/^  /, "")) end

        cond do
          String.starts_with?(first, "✻ ") ->
            acc

          String.starts_with?(first, ["❯", ">"]) ->
            parts = Enum.take_while(body, &(text(&1) != ""))
            t = unwrap([head | strip.(parts)]) |> String.replace("\n\n", " ") |> text()
            [%{role: "user", text: t, files: []} | acc]

          m = Regex.run(~r/^([A-Z][A-Za-z]*)\((.*)\)\s*$/, head) ->
            reply(acc, "", nil, printed(m, body), model)

          true ->
            reply(acc, unwrap([head | strip.(body)]), nil, [], model)
        end
      end)

    compact(%{
      format: format(),
      harness: label(),
      model: model,
      harnessVersion: version,
      turns: finish(turns)
    })
  end

  def read(opts, input) do
    cond do
      jsonl?(input["text"]) ->
        session(input["text"])

      detect(opts, input) ->
        exported(input["text"])

      true ->
        raise ArgumentError,
              "Not a Claude Code transcript#{Molecule.AgentTranscript.Markdown.suffix(input)}: expected a session .jsonl or a /export text."
    end
  end
end

defmodule Molecule.AgentTranscript.Autodetect do
  @behaviour Molecule.AgentTranscript
  alias Molecule.AgentTranscript, as: Readers

  @harness [
    Readers.ClaudeCode,
    Readers.Codex,
    Readers.MoleculeIDE,
    Readers.GeminiCLI,
    Readers.Cline,
    Readers.OpenCode,
    Readers.Pi,
    Readers.CopilotChat,
    Readers.Cursor,
    Readers.Aider
  ]
  def harness_readers, do: @harness
  def format, do: "autodetect"
  defp readers(opts), do: Keyword.get(opts, :readers, @harness ++ [Readers.MarkdownChat])
  def label(opts \\ []), do: Enum.map_join(readers(opts), ", ", & &1.label())
  defp pick(opts, input), do: Enum.find(readers(opts), & &1.detect([], input))
  def detect(opts, input), do: pick(opts, input) != nil

  def read(opts, input) do
    reader =
      pick(opts, input) ||
        raise(
          ArgumentError,
          "No transcript reader recognizes #{input["fileName"] || "this file"}. Readers tried: #{label(opts)}."
        )

    reader.read([], input)
  end
end
