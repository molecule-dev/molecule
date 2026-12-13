defmodule Molecule.AgentTranscript.CopilotChat do
  @behaviour Molecule.AgentTranscript
  import Molecule.AgentTranscript.Turns
  def format, do: "copilot-chat"
  def label, do: "GitHub Copilot Chat"

  def detect(_, input) do
    case decode(input["text"]) do
      %{"responderUsername" => name, "requests" => rows} when is_binary(name) and is_list(rows) ->
        Enum.all?(rows, fn row ->
          is_map(row) and
            (is_binary(row["message"]) or is_map(row["message"]) or is_list(row["message"])) and
            (is_nil(row["response"]) or is_list(row["response"]))
        end)

      _ ->
        false
    end
  end

  defp path(%{"uri" => uri}), do: path(uri)
  defp path(v) when is_map(v), do: v["fsPath"] || v["path"] || ""
  defp path(_), do: ""

  defp part(%{"kind" => "inlineReference"} = p, {s, out}) do
    name = p["name"] || List.last(String.split(path(p["inlineReference"]), "/"))
    {if(name == "", do: s, else: s <> "`" <> name <> "`"), out}
  end

  defp part(%{"kind" => "textEditGroup", "edits" => groups} = p, {s, out}) when is_list(groups) do
    path = path(p["uri"])
    edits = for g <- groups, is_list(g), %{"text" => v} <- g, is_binary(v), v != "", do: v

    if path != "" and edits != [],
      do: {s, out ++ [file(path, "edit", Enum.join(edits, "\n"))]},
      else: {s, out}
  end

  defp part(%{"value" => v} = p, {s, out}) when is_binary(v) and not is_map_key(p, "kind"),
    do: {s <> v, out}

  defp part(_, acc), do: acc

  def read(opts, input) do
    unless detect(opts, input),
      do:
        raise(
          ArgumentError,
          "Not a GitHub Copilot Chat transcript#{Molecule.AgentTranscript.Markdown.suffix(input)}: expected the chat.json VS Code's \"Export Chat…\" saves."
        )

    data = decode(input["text"])
    rows = Enum.reject(data["requests"], & &1["hiddenFromTranscript"])

    turns =
      Enum.reduce(rows, [], fn r, acc ->
        msg = r["message"]
        t = if is_map(msg), do: text(msg["text"]), else: text(msg)

        ts =
          if is_number(r["timestamp"]),
            do: DateTime.from_unix!(trunc(r["timestamp"]), :millisecond) |> DateTime.to_iso8601()

        acc = if r["isSystemInitiated"], do: acc, else: user(acc, t, ts)
        {answer, files} = Enum.reduce(r["response"] || [], {"", []}, &part/2)
        model = unless match?([%{role: "assistant"} | _], acc), do: r["modelId"]

        if text(answer) != "" or files != [],
          do: reply(acc, text(answer), ts, files, model),
          else: acc
      end)
      |> finish()

    name = data["responderUsername"]
    harness = if Regex.match?(~r/copilot/i, name), do: label(), else: "VS Code Chat (#{name})"
    models = for t <- turns, t[:model], uniq: true, do: t.model

    compact(%{
      format: format(),
      harness: harness,
      startedAt: List.first(turns)[:timestamp],
      turns: turns,
      model: if(length(models) == 1, do: hd(models))
    })
  end
end

defmodule Molecule.AgentTranscript.GeminiCLI do
  @behaviour Molecule.AgentTranscript
  import Molecule.AgentTranscript.Turns
  def format, do: "gemini-cli"
  def label, do: "Gemini CLI"

  def part_text(content),
    do:
      Enum.map_join(List.wrap(content), "", fn
        s when is_binary(s) -> s
        %{"text" => s} = p when is_binary(s) -> if p["thought"] === true, do: "", else: s
        _ -> ""
      end)

  defp str(v) when is_binary(v), do: v
  defp str(_), do: nil
  defp header?(m), do: is_map(m) and is_binary(m["sessionId"]) and is_binary(m["projectHash"])

  defp parse(s) do
    s = String.trim(s)

    case Jason.decode(s) do
      {:ok, m} ->
        history = if is_map(m), do: m["history"], else: m

        cond do
          is_list(history) and
            Enum.all?(
              history,
              &(is_map(&1) and &1["role"] in ["user", "model"] and is_list(&1["parts"]))
            ) and Enum.any?(history, &(&1["role"] == "model")) ->
            {:checkpoint, history}

          header?(m) and is_list(m["messages"]) ->
            {m, m["messages"]}

          true ->
            nil
        end

      _ ->
        lines = String.split(s, "\n")

        if header?(decode(hd(lines))) do
          {meta, rows} =
            Enum.reduce(lines, {%{}, []}, fn line, state -> replay(decode(line), state) end)

          {meta, Enum.map(rows, &elem(&1, 1))}
        end
    end
  end

  defp record(%{"id" => id} = r, rows) when is_binary(id), do: List.keystore(rows, id, 0, {id, r})
  defp record(_, rows), do: rows

  defp replay(%{"$rewindTo" => id}, {meta, rows}) when is_binary(id) do
    {meta,
     if(List.keymember?(rows, id, 0), do: Enum.take_while(rows, &(elem(&1, 0) != id)), else: [])}
  end

  defp replay(%{"id" => id} = r, {meta, rows}) when is_binary(id), do: {meta, record(r, rows)}

  defp replay(%{"$set" => m}, {meta, rows}) when is_map(m),
    do:
      {Map.merge(meta, m),
       if(is_list(m["messages"]), do: Enum.reduce(m["messages"], [], &record/2), else: rows)}

  defp replay(r, {meta, rows} = state),
    do:
      if(header?(r),
        do: {Map.merge(meta, r), Enum.reduce(List.wrap(r["messages"]), rows, &record/2)},
        else: state
      )

  def detect(_, input), do: parse(input["text"]) != nil

  defp writes(%{"name" => name, "args" => %{"file_path" => path} = a})
       when is_binary(path) and path != "" do
    cond do
      name == "write_file" and is_binary(a["content"]) -> [file(path, "create", a["content"])]
      name == "replace" and is_binary(a["new_string"]) -> [file(path, "edit", a["new_string"])]
      true -> []
    end
  end

  defp writes(_), do: []
  defp injected?(s), do: String.starts_with?(s, ["/", "?", "<session_context>", "<hook_context>"])

  defp checkpoint(row, {acc, skip}) do
    parts = row["parts"]
    value = text(part_text(parts))
    calls = for %{"functionCall" => call} <- parts, call, do: call

    cond do
      row["role"] == "user" and injected?(value) -> {acc, true}
      row["role"] == "user" -> {user(acc, value, nil), false}
      skip and calls == [] -> {acc, false}
      true -> {reply(acc, value, nil, Enum.flat_map(calls, &writes/1), nil), false}
    end
  end

  defp turn(m, acc) do
    value = text(part_text(m["displayContent"] || m["content"]))
    ts = str(m["timestamp"])

    case m["type"] do
      "user" ->
        if injected?(value), do: acc, else: user(acc, value, ts)

      "gemini" ->
        files =
          for %{"status" => "success"} = call <- List.wrap(m["toolCalls"]),
              f <- writes(call),
              do: f

        reply(acc, value, ts, files, str(m["model"]))

      _ ->
        acc
    end
  end

  def read(_, input) do
    {turns, ts} =
      case parse(input["text"]) do
        {:checkpoint, history} ->
          {Enum.reduce(history, {[], false}, &checkpoint/2) |> elem(0), nil}

        {m, rows} ->
          {Enum.reduce(rows, [], &turn/2), str(m["startTime"])}

        nil ->
          raise ArgumentError,
                "Not a Gemini CLI transcript#{Molecule.AgentTranscript.Markdown.suffix(input)}: expected a session .jsonl/.json or a /chat save checkpoint."
      end

    models = for t <- turns, t[:model], uniq: true, do: t.model

    compact(%{
      format: format(),
      harness: label(),
      startedAt: ts,
      turns: Enum.reverse(turns),
      model: if(length(models) == 1, do: hd(models))
    })
  end
end

defmodule Molecule.AgentTranscript.OpenCode do
  @behaviour Molecule.AgentTranscript
  import Molecule.AgentTranscript.Turns
  def format, do: "opencode"
  def label, do: "OpenCode"

  def detect(_, input) do
    case decode(input["text"]) do
      %{"info" => %{"id" => id, "time" => %{"created" => ts}}, "messages" => rows}
      when is_binary(id) and is_number(ts) and is_list(rows) ->
        Enum.all?(rows, fn
          %{"info" => %{"role" => role}, "parts" => parts} ->
            role in ["user", "assistant"] and is_list(parts)

          _ ->
            false
        end)

      _ ->
        false
    end
  end

  def writes_of_patch(patch) do
    patch
    |> String.split(~r/\r\n?|\n/)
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
        case Regex.run(~r/^\*\*\* (Add|Update) File: (.+)$/, h) do
          [_, action, path] ->
            [
              file(
                String.trim(path),
                if(action == "Add", do: "create", else: "edit"),
                Enum.join(for("+" <> v <- body, do: v), "\n")
              )
            ]

          _ ->
            []
        end

      _ ->
        []
    end)
  end

  defp writes(%{
         "type" => "tool",
         "tool" => tool,
         "state" => %{"status" => "completed", "input" => args}
       })
       when is_map(args) do
    p = args["filePath"]

    cond do
      tool == "apply_patch" and is_binary(args["patchText"]) -> writes_of_patch(args["patchText"])
      !is_binary(p) or p == "" -> []
      tool == "write" and is_binary(args["content"]) -> [file(p, "create", args["content"])]
      tool == "edit" and is_binary(args["newString"]) -> [file(p, "edit", args["newString"])]
      true -> []
    end
  end

  defp writes(_), do: []

  defp iso(v) when is_number(v),
    do: DateTime.from_unix!(trunc(v), :millisecond) |> DateTime.to_iso8601()

  defp iso(_), do: nil

  def read(opts, input) do
    unless detect(opts, input),
      do:
        raise(
          ArgumentError,
          "Not an OpenCode transcript#{Molecule.AgentTranscript.Markdown.suffix(input)}: expected the JSON `opencode export` prints."
        )

    data = decode(input["text"])

    turns =
      Enum.reduce(data["messages"], [], fn m, acc ->
        parts = m["parts"]

        body =
          for %{"type" => "text", "text" => v} = part <- parts,
              !part["synthetic"],
              !part["ignored"],
              text(v) != "",
              do: text(v)

        prose = Enum.join(body, "\n\n")
        ts = iso(m["info"]["time"]["created"])

        if m["info"]["role"] == "user" do
          user(acc, prose, ts)
        else
          model = unless match?([%{role: "assistant"} | _], acc), do: m["info"]["modelID"]
          reply(acc, prose, ts, Enum.flat_map(parts, &writes/1), model)
        end
      end)
      |> finish()

    models = for t <- turns, t[:model], uniq: true, do: t.model
    version = data["info"]["version"]

    compact(%{
      format: format(),
      harness: label(),
      harnessVersion: if(is_binary(version), do: version),
      startedAt: iso(data["info"]["time"]["created"]),
      turns: turns,
      model: if(length(models) == 1, do: hd(models))
    })
  end
end

defmodule Molecule.AgentTranscript.Pi do
  @behaviour Molecule.AgentTranscript
  import Molecule.AgentTranscript.Turns
  def format, do: "pi"
  def label, do: "Pi"

  defp header(s) do
    line = hd(String.split(s, "\n", parts: 2))

    case decode(line) do
      %{"type" => "session", "cwd" => cwd, "id" => id} = h
      when is_binary(cwd) and is_binary(id) ->
        if !Map.has_key?(h, "version") or
             (is_number(h["version"]) and h["version"] >= 1 and h["version"] <= 3),
           do: h

      _ ->
        nil
    end
  end

  def detect(_, input), do: header(input["text"]) != nil
  defp branch(nil, _, _, out), do: out

  defp branch(row, by_id, seen, out) do
    id = row["id"]

    if MapSet.member?(seen, id),
      do: out,
      else: branch(by_id[row["parentId"]], by_id, MapSet.put(seen, id), [row | out])
  end

  defp messages(records) do
    entries = Enum.filter(records, &is_binary(&1["id"]))

    if entries == [] do
      for %{"type" => "message_end", "message" => m} <- records, is_map(m) do
        ts =
          if is_number(m["timestamp"]),
            do: DateTime.from_unix!(trunc(m["timestamp"]), :millisecond) |> DateTime.to_iso8601()

        {m, ts}
      end
    else
      rows = branch(List.last(entries), Map.new(entries, &{&1["id"], &1}), MapSet.new(), [])

      for %{"type" => "message", "message" => m} = row <- rows,
          is_map(m),
          do: {m, row["timestamp"]}
    end
  end

  defp prose(content) when is_list(content) do
    lines = for %{"type" => "text", "text" => v} <- content, text(v) != "", do: text(v)
    Enum.join(lines, "\n\n")
  end

  defp prose(v), do: text(v)

  defp writes(%{"arguments" => %{"path" => path} = a, "name" => name})
       when is_binary(path) and path != "" do
    cond do
      name == "write" and is_binary(a["content"]) ->
        [file(path, "create", a["content"])]

      name == "edit" ->
        parsed = if is_binary(a["edits"]), do: Jason.decode(a["edits"]), else: {:ok, a["edits"]}

        case parsed do
          {:ok, edits} ->
            list = List.wrap(edits) ++ if(is_binary(a["oldText"]), do: [a], else: [])
            for %{"newText" => v} <- list, is_binary(v), do: file(path, "edit", v)

          _ ->
            []
        end

      true ->
        []
    end
  end

  defp writes(_), do: []

  def read(_, input) do
    h =
      header(input["text"]) ||
        raise(
          ArgumentError,
          "Not a Pi transcript#{Molecule.AgentTranscript.Markdown.suffix(input)}: expected a Pi session .jsonl whose first line is {\"type\":\"session\",…}."
        )

    records =
      for line <- tl(String.split(input["text"], "\n")), row = decode(line), is_map(row), do: row

    messages = messages(records)

    success =
      for {%{"role" => "toolResult"} = m, _} <- messages,
          m["isError"] !== true,
          do: m["toolCallId"]

    other =
      for %{"type" => "tool_execution_end", "isError" => false} = r <- records,
          do: r["toolCallId"]

    ids = MapSet.new(success ++ other)

    turns =
      Enum.reduce(messages, [], fn {m, ts}, acc ->
        case m["role"] do
          "user" ->
            user(acc, prose(m["content"]), ts)

          "assistant" ->
            files =
              for %{"type" => "toolCall"} = call <- List.wrap(m["content"]),
                  MapSet.member?(ids, call["id"]),
                  f <- writes(call),
                  do: f

            model = unless match?([%{role: "assistant"} | _], acc), do: m["model"]
            reply(acc, prose(m["content"]), ts, files, model)

          _ ->
            acc
        end
      end)
      |> finish()

    models = for t <- turns, t[:model], uniq: true, do: t.model

    compact(%{
      format: format(),
      harness: label(),
      startedAt: h["timestamp"],
      turns: turns,
      model: if(length(models) == 1, do: hd(models))
    })
  end
end

defmodule Molecule.AgentTranscript.Codex do
  @behaviour Molecule.AgentTranscript
  import Molecule.AgentTranscript.Turns
  def format, do: "codex"
  def label, do: "Codex CLI"

  defp kind(text) do
    first = Enum.find(String.split(text, "\n"), "", &(text(&1) != ""))

    cond do
      match?(%{"type" => "session_meta"}, decode(first)) ->
        :rollout

      Regex.match?(~r/^# Codex conversation\s*$/, first) and
          Regex.match?(~r/^## (User|Assistant)\s*$/m, text) ->
        :markdown

      true ->
        nil
    end
  end

  def detect(_, input), do: kind(input["text"]) != nil
  defp patches(s), do: Regex.scan(~r/\*\*\* Begin Patch.*?\*\*\* End Patch/s, s) |> List.flatten()

  def find_patches(s) do
    decoded =
      for [quoted] <- Regex.scan(~r/"(?:[^"\\]|\\.)*?\*\*\* Begin Patch(?:[^"\\]|\\.)*?"/, s),
          v = decode(quoted),
          p <- patches(v),
          do: p

    if decoded == [], do: patches(s), else: decoded
  end

  def writes_of_patch(s),
    do:
      s
      |> String.replace(~r/^\*\*\* Move to:.*$/m, "")
      |> Molecule.AgentTranscript.OpenCode.writes_of_patch()

  defp rollout(text) do
    state =
      Enum.reduce(
        String.split(text, "\n"),
        %{turns: [], models: [], model: nil, version: nil, at: nil},
        fn line, s ->
          case decode(line) do
            %{"type" => "session_meta"} = m ->
              %{
                s
                | version: m["payload"]["cli_version"],
                  at: m["payload"]["timestamp"] || m["timestamp"]
              }

            %{"type" => "turn_context", "payload" => %{"model" => model}}
            when is_binary(model) and model != "" ->
              %{s | model: model, models: Enum.uniq([model | s.models])}

            %{"type" => "response_item", "payload" => %{"type" => type} = p} = m
            when is_binary(type) ->
              ts = m["timestamp"]
              model = unless match?([%{role: "assistant"} | _], s.turns), do: s.model

              turns =
                cond do
                  type == "message" and p["role"] == "user" ->
                    typed =
                      for %{"type" => "input_text", "text" => v} <- p["content"] || [],
                          is_binary(v),
                          v != "",
                          !Regex.match?(~r/^\s*<([a-z_][a-z0-9_]*)\b[^>]*>.*<\/\1>\s*$/is, v),
                          do: text(v)

                    if typed == [],
                      do: s.turns,
                      else: [
                        compact(%{
                          role: "user",
                          timestamp: ts,
                          text: Enum.join(typed, "\n\n"),
                          files: []
                        })
                        | s.turns
                      ]

                  type == "message" and p["role"] == "assistant" ->
                    said =
                      for %{"type" => "output_text", "text" => v} <- p["content"] || [],
                          text(v) != "",
                          do: text(v)

                    if said == [],
                      do: s.turns,
                      else: reply(s.turns, Enum.join(said, "\n\n"), ts, [], model)

                  String.ends_with?(type, "call") ->
                    files =
                      Enum.flat_map(
                        find_patches(p["input"] || p["arguments"] || ""),
                        &writes_of_patch/1
                      )

                    if files == [], do: s.turns, else: reply(s.turns, "", ts, files, model)

                  true ->
                    s.turns
                end

              %{s | turns: turns}

            _ ->
              s
          end
        end
      )

    compact(%{
      format: format(),
      harness: label(),
      startedAt: state.at,
      harnessVersion: state.version,
      model: if(length(state.models) == 1, do: hd(state.models)),
      turns: Enum.reverse(state.turns)
    })
  end

  defp sections(lines, pattern) do
    Enum.chunk_while(
      lines,
      [],
      fn line, acc ->
        if Regex.match?(pattern, line),
          do: {:cont, Enum.reverse(acc), [line]},
          else: {:cont, [line | acc]}
      end,
      fn acc -> {:cont, Enum.reverse(acc), []} end
    )
    |> Enum.drop(1)
  end

  defp activity(body) do
    body
    |> Enum.map(&String.replace(&1, ~r/^ {4}/, ""))
    |> sections(~r/^(Add: .+|Update(?: \{[^}]*\})?: .+|Delete(?: \{[^}]*\})?: |file changes: )/)
    |> Enum.flat_map(fn [h | rows] ->
      case Regex.run(~r/^(Add|Update)(?: \{[^}]*\})?: (.+)$/, h) do
        [_, action, path] ->
          lines =
            if action == "Add",
              do: rows,
              else: for("+" <> v <- rows, !String.starts_with?(v, "++"), do: v)

          value = lines |> Enum.map_join("\n", &String.trim_trailing/1) |> String.trim_trailing()
          [file(text(path), if(action == "Add", do: "create", else: "edit"), value)]

        _ ->
          []
      end
    end)
  end

  defp markdown(s) do
    turns =
      String.split(s, ~r/\r\n?|\n/)
      |> sections(~r/^## (User|Assistant|Activity)\s*$/)
      |> Enum.reduce([], fn [h | body], acc ->
        value = text(Enum.join(body, "\n"))

        case text(h) do
          "## User" -> user(acc, value, nil)
          "## Assistant" -> reply(acc, value, nil, [], nil)
          "## Activity" -> reply(acc, "", nil, activity(body), nil)
        end
      end)

    %{format: format(), harness: label(), turns: finish(turns)}
  end

  def read(_, input) do
    case kind(input["text"]) do
      :rollout ->
        rollout(input["text"])

      :markdown ->
        markdown(input["text"])

      nil ->
        raise ArgumentError,
              "Not a Codex CLI transcript#{Molecule.AgentTranscript.Markdown.suffix(input)}: expected a rollout .jsonl or a Markdown export."
    end
  end
end
