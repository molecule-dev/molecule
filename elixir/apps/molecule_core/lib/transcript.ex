defmodule Molecule.AgentTranscript.Markdown do
  @moduledoc "Parse speaker markers outside Markdown fences without interpreting embedded code."
  @names "(user|human|you|me|assistant|ai|bot|model|agent|claude|chatgpt|gpt|gemini|copilot|cursor)"
  @styles [
    heading: ~r/^\x23{1,4}\s+#{@names}\s*:?\s*$/i,
    bold: ~r/^\*\*#{@names}(?::\*\*|\*\*:?)\s*(.*)$/i,
    plain: ~r/^#{@names}:\s*(.*)$/i
  ]
  @header ~r/^_Exported on .+ from Cursor(?: \(([^)]+)\))?_\s*$/
  @speaker ~r/^\*\*(User|Cursor)\*\*\s*$/
  defp lines(text), do: String.split(text, ~r/\r\n?|\n/)

  defp marked(text) do
    {lines, _} =
      Enum.map_reduce(lines(text), nil, fn line, fence ->
        mark =
          case Regex.run(~r/^\s*(`{3,}|~{3,})/, line) do
            [_, m] -> String.first(m)
            _ -> nil
          end

        next =
          cond do
            is_nil(fence) -> mark
            fence == mark -> nil
            true -> fence
          end

        speaker =
          unless fence || mark do
            Enum.find_value(@styles, fn {style, pattern} ->
              case Regex.run(pattern, line) do
                [_, name | rest] ->
                  role =
                    if String.downcase(name) in ~w(user human you me),
                      do: "user",
                      else: "assistant"

                  {style, role, String.trim(List.first(rest) || "")}

                _ ->
                  nil
              end
            end)
          end

        {{line, speaker}, next}
      end)

    lines
  end

  def style(text) do
    markers = for {_, {style, role, _}} <- marked(text), do: {style, role}

    with [{first, _} | _] <- markers,
         true <- {first, "user"} in markers and {first, "assistant"} in markers,
         do: first,
         else: (_ -> nil)
  end

  def cursor?(text) do
    case Enum.reject(lines(text), &(String.trim(&1) == "")) do
      ["# " <> _, header | rest] ->
        Regex.match?(@header, header) and Enum.any?(rest, &Regex.match?(@speaker, &1))

      _ ->
        false
    end
  end

  def cursor(text) do
    version =
      Enum.find_value(lines(text), fn line ->
        case Regex.run(@header, line) do
          [_, v] -> v
          _ -> nil
        end
      end)

    entries =
      for line <- lines(text) do
        case Regex.run(@speaker, line) do
          [_, name] -> {line, {:cursor, if(name == "User", do: "user", else: "assistant"), ""}}
          _ -> {line, nil}
        end
      end

    base = %{format: "cursor", harness: "Cursor", turns: turns(entries, :cursor)}
    if version, do: Map.put(base, :harnessVersion, version), else: base
  end

  def chat(text) do
    style =
      style(text) ||
        raise(ArgumentError, "Not a Markdown chat: no user and assistant speaker markers.")

    %{format: "markdown-chat", harness: "Markdown chat", turns: turns(marked(text), style)}
  end

  defp turns(entries, style) do
    {out, role, body} =
      Enum.reduce(entries, {[], nil, []}, fn
        {_, {^style, speaker, rest}}, {out, role, body} ->
          {close(out, role, body, style), speaker, [rest]}

        {line, _}, {out, role, body} ->
          {out, role, [line | body]}
      end)

    result = close(out, role, body, style) |> Enum.reverse()

    if style == :cursor,
      do: result,
      else:
        Enum.map(result, fn t ->
          %{t | text: t.text |> String.replace(~r/\n+-{3,}\s*$/, "") |> String.trim()}
        end)
  end

  defp close(out, nil, _, _), do: out

  defp close(out, role, body, style) do
    body = Enum.drop_while(body, &(String.trim(&1) == ""))

    body =
      if style == :cursor and body != [] and String.trim(hd(body)) == "---",
        do: tl(body),
        else: body

    text = body |> Enum.reverse() |> Enum.join("\n") |> String.trim()

    case out do
      _ when text == "" -> out
      [%{role: ^role} = last | tail] -> [%{last | text: last.text <> "\n\n" <> text} | tail]
      _ -> [%{role: role, text: text, files: []} | out]
    end
  end

  def suffix(%{"fileName" => file}) when is_binary(file) and file != "", do: " (#{file})"
  def suffix(_), do: ""
end

defmodule Molecule.AgentTranscript.Cursor do
  @behaviour Molecule.AgentTranscript
  alias Molecule.AgentTranscript.Markdown
  def format, do: "cursor"
  def label, do: "Cursor"
  def detect(_, input), do: Markdown.cursor?(input["text"])

  def read(opts, input) do
    unless detect(opts, input),
      do:
        raise(
          ArgumentError,
          ~s(Not a Cursor transcript#{Markdown.suffix(input)}: expected a Cursor "Export Chat" Markdown file.)
        )

    Markdown.cursor(input["text"])
  end
end

defmodule Molecule.AgentTranscript.MarkdownChat do
  @behaviour Molecule.AgentTranscript
  alias Molecule.AgentTranscript.Markdown
  def format, do: "markdown-chat"
  def label, do: "Markdown chat"
  def detect(_, input), do: Markdown.style(input["text"]) != nil

  def read(opts, input) do
    unless detect(opts, input),
      do:
        raise(
          ArgumentError,
          "Not a Markdown chat#{Markdown.suffix(input)}: expected User and Assistant speaker markers (`## User`, `**User:**` or `User:`)."
        )

    Markdown.chat(input["text"])
  end
end

defmodule Molecule.AgentTranscript.Turns do
  @moduledoc false
  def text(v) when is_binary(v), do: String.trim(v)
  def text(_), do: ""
  def compact(map), do: Map.reject(map, fn {_, v} -> is_nil(v) end)

  def finish(turns),
    do: turns |> Enum.reverse() |> Enum.reject(&(&1.text == "" and &1.files == []))

  def user(turns, "", _), do: turns

  def user(turns, t, ts),
    do: [compact(%{role: "user", text: t, files: [], timestamp: ts}) | turns]

  def reply(turns, t, ts, files, model, unique \\ false) do
    {turn, rest} =
      case turns do
        [%{role: "assistant"} = last | rest] -> {last, rest}
        _ -> {%{role: "assistant", text: "", files: [], timestamp: ts}, turns}
      end

    body =
      cond do
        turn.text == "" -> t
        t == "" or (unique and String.ends_with?(turn.text, t)) -> turn.text
        true -> turn.text <> "\n\n" <> t
      end

    next =
      Map.merge(turn, %{text: body, files: turn.files ++ files, model: turn[:model] || model})

    [compact(next) | rest]
  end

  def file(path, kind, content, complete \\ true),
    do: %{path: path, kind: kind, text: content, complete: complete}

  def decode(v) when is_binary(v) do
    case Jason.decode(v) do
      {:ok, val} -> val
      _ -> nil
    end
  end

  def decode(_), do: nil
end

defmodule Molecule.AgentTranscript.MoleculeIDE do
  @behaviour Molecule.AgentTranscript
  import Molecule.AgentTranscript.Turns
  def format, do: "molecule-ide"
  def label, do: "Molecule IDE"

  defp parse(s) do
    data =
      case decode(s) do
        list when is_list(list) -> %{"messages" => list}
        m when is_map(m) -> m
        _ -> %{}
      end

    msgs = data["messages"]

    if is_list(msgs) and msgs != [] and Enum.all?(msgs, &(is_map(&1) and is_binary(&1["role"]))) and
         (Map.has_key?(data, "projectId") or Map.has_key?(data, "aiContext") or
            Enum.any?(msgs, &marked/1)),
       do: data
  end

  defp marked(m),
    do:
      is_list(m["blocks"]) or
        (is_list(m["toolCalls"]) and
           Enum.any?(m["toolCalls"], &(is_map(&1) && &1["name"] && &1["input"])))

  def detect(_, input), do: parse(input["text"]) != nil

  defp writes(%{"name" => name, "input" => %{"path" => path} = args})
       when is_binary(path) and path != "" do
    case name do
      "write_file" ->
        case args["content"] do
          t when is_binary(t) ->
            elided = Regex.match?(~r/^\[elided \d+ chars; the file is on disk\]$/, t)
            [file(path, "create", if(elided, do: "", else: t), !elided)]

          _ ->
            []
        end

      "edit_file" ->
        edits = if is_list(args["replacements"]), do: args["replacements"], else: [args]
        for %{"new_string" => v} <- edits, is_binary(v), do: file(path, "edit", v)

      _ ->
        []
    end
  end

  defp writes(_), do: []

  def read(_, input) do
    conv =
      parse(input["text"]) ||
        raise(
          ArgumentError,
          "Not a Molecule IDE conversation: expected { messages: [...] } with tool calls."
        )

    msgs = conv["messages"]
    models = for m <- msgs, m["role"] == "assistant", m["model"], uniq: true, do: m["model"]

    turns =
      Enum.reduce(msgs, [], fn m, acc ->
        t = text(m["content"])

        case m["role"] do
          "user" ->
            if m["hidden"] || Regex.match?(~r/^\s*\[(auto-continue|project-context)\]/, t),
              do: acc,
              else: user(acc, t, m["timestamp"])

          "assistant" ->
            reply(
              acc,
              t,
              m["timestamp"],
              Enum.flat_map(m["toolCalls"] || [], &writes/1),
              m["model"]
            )

          _ ->
            acc
        end
      end)

    compact(%{
      format: format(),
      harness: label(),
      model: if(length(models) == 1, do: hd(models)),
      startedAt: conv["createdAt"] || hd(msgs)["timestamp"],
      turns: finish(turns)
    })
  end
end

defmodule Molecule.AgentTranscript.Cline do
  @behaviour Molecule.AgentTranscript
  import Molecule.AgentTranscript.Turns
  def format, do: "cline"
  def label, do: "Cline / Roo Code"

  def detect(_, input) do
    msgs = decode(input["text"])

    is_list(msgs) and
      Enum.all?(msgs, &(is_map(&1) and is_number(&1["ts"]) and &1["type"] in ["say", "ask"])) and
      Enum.any?(msgs, &(&1["say"] in ~w(task text user_feedback)))
  end

  def replacements_of(diff) do
    lines = String.split(diff, ~r/\r\n?|\n/)

    cond do
      Enum.any?(lines, &Regex.match?(~r/^(-{7,}|<{7}) SEARCH$/, String.trim(&1))) ->
        {_, _, _, out} =
          Enum.reduce(lines, {nil, false, [], []}, fn raw, {mode, edit, parts, out} = state ->
            l = String.trim(raw)

            cond do
              Regex.match?(~r/^(-{7,}|<{7}) SEARCH$/, l) ->
                {:search, false, [], out}

              mode == :search and l == "=======" ->
                {:replace, edit, [], out}

              mode == :replace and Regex.match?(~r/^(\+{7,}|>{7}) REPLACE$/, l) ->
                {nil, false, [],
                 out ++ [%{text: Enum.join(Enum.reverse(parts), "\n"), create: !edit}]}

              mode == :search and l != "" and !Regex.match?(~r/^(:start_line:\d+|-------)$/, l) ->
                {:search, true, [], out}

              mode == :replace ->
                {mode, edit, [raw | parts], out}

              true ->
                state
            end
          end)

        out

      Enum.any?(lines, &String.starts_with?(&1, "*** Begin Patch")) ->
        lines
        |> Enum.chunk_while(
          [],
          fn line, acc ->
            if String.starts_with?(line, "*** "),
              do: {:cont, Enum.reverse(acc), [line]},
              else: {:cont, [line | acc]}
          end,
          fn acc -> {:cont, Enum.reverse(acc), []} end
        )
        |> Enum.flat_map(fn
          [h | body] ->
            if String.starts_with?(h, ["*** Add File: ", "*** Update File: "]),
              do: [
                %{
                  create: String.starts_with?(h, "*** Add"),
                  text: Enum.join(for("+" <> v <- body, do: v), "\n")
                }
              ],
              else: []

          _ ->
            []
        end)

      true ->
        []
    end
  end

  defp writes(%{"path" => path, "tool" => tool} = v)
       when is_binary(path) and path != "" and
              tool in ~w(editedExistingFile appliedDiff newFileCreated) do
    changes = if is_binary(v["diff"]), do: replacements_of(v["diff"]), else: []

    cond do
      is_binary(v["content"]) and (tool == "newFileCreated" or changes == []) ->
        [file(path, "create", v["content"])]

      changes == [] ->
        [file(path, "edit", "", false)]

      true ->
        Enum.map(changes, &file(path, if(&1.create, do: "create", else: "edit"), &1.text))
    end
  end

  defp writes(_), do: []
  defp date(ts), do: DateTime.from_unix!(trunc(ts), :millisecond) |> DateTime.to_iso8601()

  def read(opts, input) do
    unless detect(opts, input),
      do:
        raise(
          ArgumentError,
          "Not a Cline / Roo Code transcript#{Molecule.AgentTranscript.Markdown.suffix(input)}: expected a task's ui_messages.json."
        )

    msgs = decode(input["text"])
    cline = Enum.any?(msgs, &(&1["say"] == "task"))

    {turns, _, _} =
      Enum.reduce(msgs, {[], false, MapSet.new()}, fn m, {acc, started, seen} = state ->
        t = text(m["text"])
        ts = date(m["ts"])
        say = m["say"]
        ask = m["ask"]

        cond do
          m["partial"] ->
            state

          m["type"] == "say" and (say == "task" or (say == "text" and !cline and !started)) ->
            {user(acc, t, ts), true, seen}

          m["type"] == "say" and say == "user_feedback" ->
            {user(acc, t, ts), started, seen}

          (m["type"] == "say" and say == "text") or "completion_result" in [ask, say] ->
            {reply(acc, t, ts, [], nil, true), started, seen}

          m["type"] == "ask" and ask in ["followup", "plan_mode_respond"] ->
            prose =
              case decode(t) do
                %{"question" => q} when is_binary(q) -> q
                %{"response" => q} when is_binary(q) -> q
                _ -> t
              end

            {reply(acc, text(prose), ts, [], nil, true), started, seen}

          "tool" in [ask, say] ->
            items = writes(decode(t))

            {files, seen} =
              Enum.reduce(items, {[], seen}, fn f, {out, set} ->
                k = {f.path, f.kind, f.text}
                if MapSet.member?(set, k), do: {out, set}, else: {out ++ [f], MapSet.put(set, k)}
              end)

            if items == [], do: state, else: {reply(acc, "", ts, files, nil, true), started, seen}

          true ->
            state
        end
      end)

    %{
      format: format(),
      harness: if(cline, do: "Cline", else: "Roo Code"),
      startedAt: date(hd(msgs)["ts"]),
      turns: finish(turns)
    }
  end
end
