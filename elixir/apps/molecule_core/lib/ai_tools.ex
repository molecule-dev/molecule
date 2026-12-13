defmodule Molecule.AiTools do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-tools`.

  Provides tool schemas, input normalization and aliasing, path & command guards,
  secret redaction, line-level LCS diffing, edit excerpts, deferred tool catalog,
  skill discovery, agent prompt assembly, and local/sandbox execution backends.
  """

  @max_read_size 5 * 1024 * 1024
  @max_write_size 10 * 1024 * 1024
  @max_output_size 100 * 1024
  @max_search_context_lines 40
  @max_batch_read_files 25
  @max_read_call_chars 60_000
  @read_result_envelope_chars 1_000
  @max_read_return_chars 59_000
  @max_search_results 50
  @max_find_results 100
  @max_brace_glob_alternatives 16
  @edit_excerpt_context_lines 3
  @edit_excerpt_max_lines 60
  @edit_excerpt_max_line_chars 240
  @write_echo_max_lines 40
  @write_echo_max_chars 3_000
  @max_diff_cells 4_194_304

  @default_search_excluded_dirs [
    "node_modules",
    "bower_components",
    ".git",
    ".svn",
    ".hg",
    "CVS",
    "dist",
    ".next",
    ".vite",
    "molecule"
  ]

  @param_aliases %{
    "command" => ~w(cmd shell script bash commandLine command_line run),
    "path" => ~w(file filePath file_path filename file_name filepath target),
    "content" => ~w(contents body text data source markdown fileContent file_content),
    "pattern" => ~w(query regex search searchPattern search_pattern text),
    "old_path" => ~w(from src source sourcePath source_path oldPath old),
    "new_path" => ~w(to dest destination destinationPath destination_path newPath new),
    "name" => ~w(skill skillName skill_name title planName plan_name),
    "cwd" => ~w(dir directory workdir workingDirectory working_directory),
    "include" => ~w(glob filePattern file_pattern)
  }

  @non_secret_values MapSet.new([
                       "current-password",
                       "new-password",
                       "one-time-code",
                       "webauthn",
                       "password",
                       "username"
                     ])

  @secret_keywords "SECRET|PASSWORD|PASSWD|PWD|TOKEN|API_KEY|APIKEY|PRIVATE_KEY|DATABASE_URL|REDIS_URL|AUTH(?!OR(?!IZ))|CREDENTIAL|ACCESS_KEY|SIGNING_KEY|ENCRYPTION_KEY|CONNECTION_STRING|SERVICE_ACCOUNT|DSN|SMTP_PASS|_KEY"

  @secret_key_regex Regex.compile!(
                      "^(.*(?:#{@secret_keywords})[A-Za-z0-9_]*)=(?![{<])(.+)$",
                      "im"
                    )

  @secret_env_assignment_regex Regex.compile!(
                                 "^((?:export[ \\t]+)?[A-Za-z0-9_]*(?:#{@secret_keywords})[A-Za-z0-9_]*)=(?![{<])(.+)$",
                                 "im"
                               )

  @secret_json_dq_regex Regex.compile!(
                          "((?<![\\w@/.-])['\"]?(?:\\w*(?:#{@secret_keywords})\\w*)['\"]?\\s*[:=]\\s*)\"(?:[^\"\\\\\\n]|\\\\.)*(?:\"|(?=\\n)|$)",
                          "i"
                        )

  @secret_json_sq_regex Regex.compile!(
                          "((?<![\\w@/.-])['\"]?(?:\\w*(?:#{@secret_keywords})\\w*)['\"]?\\s*[:=]\\s*)'(?:[^'\\\\\\n]|\\\\.)*(?:'|(?=\\n)|$)",
                          "i"
                        )

  @redaction_mask_regex ~r/'\[REDACTED\]'|"\[REDACTED\]"|=[ \t]*\[REDACTED\]/

  defmodule ToolInputError do
    defexception [:message, :tool_name, :missing]
  end

  def constants do
    %{
      max_read_size: @max_read_size,
      max_write_size: @max_write_size,
      max_output_size: @max_output_size,
      max_search_context_lines: @max_search_context_lines,
      max_batch_read_files: @max_batch_read_files,
      max_read_call_chars: @max_read_call_chars,
      read_result_envelope_chars: @read_result_envelope_chars,
      max_read_return_chars: @max_read_return_chars,
      max_search_results: @max_search_results,
      max_find_results: @max_find_results,
      max_brace_glob_alternatives: @max_brace_glob_alternatives,
      edit_excerpt_context_lines: @edit_excerpt_context_lines,
      edit_excerpt_max_lines: @edit_excerpt_max_lines,
      edit_excerpt_max_line_chars: @edit_excerpt_max_line_chars,
      write_echo_max_lines: @write_echo_max_lines,
      write_echo_max_chars: @write_echo_max_chars,
      default_search_excluded_dirs: @default_search_excluded_dirs
    }
  end

  def tool_schemas do
    %{
      "list_files" => %{
        "name" => "list_files",
        "description" => "List files and directories at the given path.",
        "parameters" => %{
          "type" => "object",
          "properties" => %{
            "path" => %{"type" => "string", "description" => "Directory path to list."}
          },
          "required" => []
        }
      },
      "read_file" => %{
        "name" => "read_file",
        "description" => "Read one or more files from the project workspace.",
        "parameters" => %{
          "type" => "object",
          "properties" => %{
            "path" => %{"type" => "string", "description" => "Path to a single file to read."},
            "paths" => %{
              "type" => "array",
              "items" => %{"type" => "string"},
              "description" => "Paths to several files to read in one call."
            },
            "offset" => %{"type" => "number", "description" => "First line to return, 1-based."},
            "limit" => %{"type" => "number", "description" => "Number of lines to return."}
          },
          "required" => []
        }
      },
      "write_file" => %{
        "name" => "write_file",
        "description" => "Create or overwrite a file with full content.",
        "parameters" => %{
          "type" => "object",
          "properties" => %{
            "intentional_redaction_placeholder" => %{"type" => "boolean"},
            "path" => %{"type" => "string"},
            "content" => %{"type" => "string"}
          },
          "required" => ["path", "content"]
        }
      },
      "edit_file" => %{
        "name" => "edit_file",
        "description" => "Make targeted search-and-replace edits to a file.",
        "parameters" => %{
          "type" => "object",
          "properties" => %{
            "intentional_redaction_placeholder" => %{"type" => "boolean"},
            "path" => %{"type" => "string"},
            "old_string" => %{"type" => "string"},
            "new_string" => %{"type" => "string"},
            "replace_all" => %{"type" => "boolean"},
            "replacements" => %{
              "type" => "array",
              "items" => %{
                "type" => "object",
                "properties" => %{
                  "old_string" => %{"type" => "string"},
                  "new_string" => %{"type" => "string"},
                  "replace_all" => %{"type" => "boolean"}
                },
                "required" => ["old_string", "new_string"]
              }
            }
          },
          "required" => ["path"]
        }
      },
      "search_files" => %{
        "name" => "search_files",
        "description" => "Search file contents matching a regular expression or literal pattern.",
        "parameters" => %{
          "type" => "object",
          "properties" => %{
            "pattern" => %{"type" => "string"},
            "path" => %{"type" => "string"},
            "include" => %{"type" => "string"},
            "contextLines" => %{"type" => "number"}
          },
          "required" => ["pattern"]
        }
      },
      "find_files" => %{
        "name" => "find_files",
        "description" => "Find files by name or glob pattern.",
        "parameters" => %{
          "type" => "object",
          "properties" => %{
            "pattern" => %{"type" => "string"},
            "path" => %{"type" => "string"}
          },
          "required" => ["pattern"]
        }
      },
      "create_directory" => %{
        "name" => "create_directory",
        "description" => "Create a directory and any missing parent directories.",
        "parameters" => %{
          "type" => "object",
          "properties" => %{"path" => %{"type" => "string"}},
          "required" => ["path"]
        }
      },
      "rename_file" => %{
        "name" => "rename_file",
        "description" => "Rename or move a file or directory.",
        "parameters" => %{
          "type" => "object",
          "properties" => %{
            "old_path" => %{"type" => "string"},
            "new_path" => %{"type" => "string"}
          },
          "required" => ["old_path", "new_path"]
        }
      },
      "delete_file" => %{
        "name" => "delete_file",
        "description" => "Delete a file or directory.",
        "parameters" => %{
          "type" => "object",
          "properties" => %{"path" => %{"type" => "string"}},
          "required" => ["path"]
        }
      },
      "exec_command" => %{
        "name" => "exec_command",
        "description" => "Run a shell command in the workspace.",
        "parameters" => %{
          "type" => "object",
          "properties" => %{
            "command" => %{"type" => "string"},
            "description" => %{"type" => "string"},
            "cwd" => %{"type" => "string"},
            "timeout" => %{"type" => "number"},
            "run_in_background" => %{"type" => "boolean"}
          },
          "required" => ["command"]
        }
      },
      "wait_for_task" => %{
        "name" => "wait_for_task",
        "description" => "Wait for a background task started by exec_command.",
        "parameters" => %{
          "type" => "object",
          "properties" => %{
            "taskId" => %{"type" => "string"},
            "timeout" => %{"type" => "number"}
          },
          "required" => ["taskId"]
        }
      },
      "save_plan" => %{
        "name" => "save_plan",
        "description" => "Save an implementation plan markdown file with a checklist.",
        "parameters" => %{
          "type" => "object",
          "properties" => %{
            "name" => %{"type" => "string"},
            "content" => %{"type" => "string"},
            "packages" => %{"type" => "array", "items" => %{"type" => "string"}}
          },
          "required" => ["name", "content"]
        }
      },
      "load_skill" => %{
        "name" => "load_skill",
        "description" => "Load a skill document by name or path.",
        "parameters" => %{
          "type" => "object",
          "properties" => %{"name" => %{"type" => "string"}},
          "required" => ["name"]
        }
      }
    }
  end

  def tool_names do
    ~w(list_files read_file write_file edit_file search_files find_files create_directory rename_file delete_file exec_command wait_for_task save_plan load_skill)
  end

  # ── Utilities: shell quoting, control chars, redaction, path guards ────────

  def shell_quote(s) when is_binary(s) do
    "'" <> String.replace(s, "'", "'\\''") <> "'"
  end

  def shell_quote(nil),
    do: raise(ArgumentError, "shellQuote expected a string, received undefined")

  def shell_quote(other) do
    type =
      cond do
        is_number(other) -> "number"
        is_boolean(other) -> "boolean"
        is_map(other) or is_list(other) -> "object"
        true -> inspect(other)
      end

    raise ArgumentError, "shellQuote expected a string, received #{type}"
  end

  def strip_control_chars(s) when is_binary(s) do
    Regex.replace(~r/[\x00-\x08\x0B\x0C\x0E-\x1F]/, s, "")
  end

  def redact_secrets(s) when is_binary(s) do
    s
    |> then(&Regex.replace(@secret_key_regex, &1, "\\1=[REDACTED]"))
    |> replace_json_secrets(@secret_json_dq_regex, "\"")
    |> replace_json_secrets(@secret_json_sq_regex, "'")
  end

  def redact_secrets_in_code(s) when is_binary(s) do
    Regex.replace(@secret_env_assignment_regex, s, "\\1=[REDACTED]")
  end

  defp replace_json_secrets(text, regex, quote_char) do
    matches = Regex.scan(regex, text, return: :index)

    if matches == [] do
      text
    else
      {chunks, last} =
        Enum.reduce(matches, {[], 0}, fn [{offset, len}, {_, prefix_len} | _], {acc, pos} ->
          match_str = binary_part(text, offset, len)
          prefix = binary_part(text, offset, prefix_len)
          val_part = binary_part(text, offset + prefix_len, len - prefix_len)

          inner =
            if byte_size(val_part) >= 2 and String.ends_with?(val_part, quote_char) do
              binary_part(val_part, 1, byte_size(val_part) - 2)
            else
              binary_part(val_part, 1, max(0, byte_size(val_part) - 1))
            end

          after_slice = binary_part(text, offset + len, byte_size(text) - (offset + len))
          before_start = max(0, offset - 16)
          before_slice = binary_part(text, before_start, offset - before_start)

          keep? =
            Regex.match?(~r/^\s*\|/, after_slice) or
              Regex.match?(~r/\btype\s+$/, before_slice) or
              Regex.match?(~r/^[\^~]?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/, inner) or
              inner == "" or
              MapSet.member?(@non_secret_values, String.downcase(inner))

          replacement =
            if keep?, do: match_str, else: "#{prefix}#{quote_char}[REDACTED]#{quote_char}"

          {[acc, binary_part(text, pos, offset - pos), replacement], offset + len}
        end)

      IO.iodata_to_binary([chunks, binary_part(text, last, byte_size(text) - last)])
    end
  end

  def is_env_file_path?(path) when is_binary(path) do
    base = path |> String.split(["/", "\\"]) |> List.last() |> to_string() |> String.downcase()
    base == ".env" or String.starts_with?(base, ".env.") or String.ends_with?(base, ".env")
  end

  def added_redaction_mask?(next_text, prev_text \\ nil) do
    added_redaction_mask(next_text, prev_text) != nil
  end

  def added_redaction_mask(next_text, prev_text \\ nil) when is_binary(next_text) do
    prev_count =
      if is_binary(prev_text) do
        length(Regex.scan(@redaction_mask_regex, prev_text))
      else
        0
      end

    next_matches = Regex.scan(@redaction_mask_regex, next_text)

    if length(next_matches) > prev_count do
      next_matches |> List.last() |> List.first()
    else
      nil
    end
  end

  def resolve_path(path, root) when is_binary(path) and is_binary(root) do
    clean_root = posix_normalize(root)
    clean_path = String.replace(path, "\0", "")

    if String.starts_with?(clean_path, "/") do
      posix_normalize(clean_path)
    else
      posix_normalize(clean_root <> "/" <> clean_path)
    end
  end

  def is_outside_root?(path, root) when is_binary(path) and is_binary(root) do
    resolved = resolve_path(path, root)
    norm_root = posix_normalize(root)

    if norm_root == "/" do
      false
    else
      not (resolved == norm_root or String.starts_with?(resolved, norm_root <> "/"))
    end
  end

  defp posix_normalize(path) do
    abs? = String.starts_with?(path, "/")
    parts = String.split(path, "/", trim: true)

    stack =
      Enum.reduce(parts, [], fn
        ".", acc -> acc
        "..", [] -> if abs?, do: [], else: [".."]
        "..", [".." | _] = acc -> [".." | acc]
        "..", [_ | rest] -> rest
        seg, acc -> [seg | acc]
      end)
      |> Enum.reverse()

    case {abs?, stack} do
      {true, []} -> "/"
      {true, list} -> "/" <> Enum.join(list, "/")
      {false, []} -> "."
      {false, list} -> Enum.join(list, "/")
    end
  end

  def check_blocked_command(cmd) when is_binary(cmd) do
    trimmed = String.trim(cmd)

    cond do
      Regex.match?(
        ~r/(?:^|[;&|]\s*)(?:\/usr\/bin\/|\/bin\/)?(?:env|printenv)(?:\s|$|[;|&>])/i,
        trimmed
      ) ->
        "Command blocked: dumping process environment variables is not permitted. Nothing in this command ran."

      Regex.match?(~r/\/proc\/[^\/\s]+\/environ/i, trimmed) ->
        "Command blocked: reading /proc/*/environ is not permitted. Nothing in this command ran."

      Regex.match?(~r/\/etc\/mol\b/i, trimmed) ->
        "Command blocked: reading /etc/mol is not permitted. Nothing in this command ran."

      Regex.match?(~r/\b(?:process\.env|os\.environ|ENV\.to_h|System\.get_env\(\))\b/, trimmed) ->
        "Command blocked: dumping process environment via an interpreter is not permitted. Nothing in this command ran."

      true ->
        nil
    end
  end

  # ── Input normalization & guard ──────────────────────────────────────────

  def normalize_tool_input(schema, raw) when is_map(schema) do
    input = if is_map(raw), do: Map.new(raw, fn {k, v} -> {to_string(k), v} end), else: %{}
    params = schema["parameters"] || %{}
    props = params["properties"] || %{}
    required = params["required"] || []

    normalized =
      Enum.reduce(props, input, fn {canonical, prop_spec}, acc ->
        acc =
          if Map.has_key?(acc, canonical) and not is_nil(acc[canonical]) do
            acc
          else
            aliases =
              Map.get(@param_aliases, canonical, []) ++
                case_variants(canonical)

            case Enum.find(aliases, fn a -> Map.has_key?(acc, a) and not is_nil(acc[a]) end) do
              nil -> acc
              found -> acc |> Map.put(canonical, acc[found]) |> Map.delete(found)
            end
          end

        case {prop_spec["type"], Map.get(acc, canonical)} do
          {"string", v} when is_number(v) or is_boolean(v) ->
            Map.put(acc, canonical, to_string(v))

          _ ->
            acc
        end
      end)

    missing =
      Enum.filter(required, fn req ->
        val = Map.get(normalized, req)
        is_nil(val) or (props[req]["type"] == "string" and val == "")
      end)

    if missing == [] do
      {:ok, normalized}
    else
      {:error, missing_param_error(schema, input, missing), missing}
    end
  end

  defp case_variants(key) do
    snake =
      key
      |> String.replace(~r/([A-Z])/, "_\\1")
      |> String.downcase()

    camel =
      case String.split(key, "_") do
        [first | rest] -> first <> Enum.map_join(rest, &String.capitalize/1)
        _ -> key
      end

    Enum.uniq([snake, camel]) -- [key]
  end

  def missing_param_error(schema, input, missing) do
    name = schema["name"] || "tool"
    props = get_in(schema, ["parameters", "properties"]) || %{}
    required = get_in(schema, ["parameters", "required"]) || []
    sent_keys = if is_map(input), do: Map.keys(input), else: []

    example_pairs =
      Enum.map(required, fn k ->
        placeholder =
          case props[k]["type"] do
            "number" -> 0
            "boolean" -> true
            "array" -> []
            t when is_binary(t) -> "<#{t}>"
            _ -> "<value>"
          end

        {k, placeholder}
      end)

    example_json = Jason.encode!(Jason.OrderedObject.new(example_pairs))
    sent_desc = if sent_keys == [], do: "(nothing)", else: Enum.join(sent_keys, ", ")
    missing_desc = Enum.map_join(missing, ", ", &~s("#{&1}"))
    noun = if length(missing) == 1, do: "parameter", else: "parameters"

    "#{name} needs the #{noun} #{missing_desc}. You sent: #{sent_desc}. Call it as #{example_json}. This is a parameter-name problem, not a broken tool — retry the same call with the names above."
  end

  def guard_tool_execute(schema, impl) when is_map(schema) and is_function(impl, 1) do
    fn raw ->
      case normalize_tool_input(schema, raw) do
        {:ok, normalized} -> impl.(normalized)
        {:error, msg, _missing} -> %{"error" => msg}
      end
    end
  end

  # ── Line diff & edit excerpts ────────────────────────────────────────────

  def count_lines(""), do: 0
  def count_lines(content) when is_binary(content), do: length(String.split(content, "\n"))

  def diff_line_count(old_lines, new_lines) when is_list(old_lines) and is_list(new_lines) do
    common = lcs_length(old_lines, new_lines)

    %{
      "added" => length(new_lines) - common,
      "removed" => length(old_lines) - common
    }
  end

  def diff_line_count(old_text, new_text) when is_binary(old_text) and is_binary(new_text) do
    old_lines = if old_text == "", do: [], else: String.split(old_text, "\n")
    new_lines = if new_text == "", do: [], else: String.split(new_text, "\n")
    diff_line_count(old_lines, new_lines)
  end

  defp lcs_length([], _), do: 0
  defp lcs_length(_, []), do: 0

  defp lcs_length(a, b) do
    if length(a) * length(b) > @max_diff_cells do
      ordered_common_lines(a, b)
    else
      {rows, cols} = if length(b) > length(a), do: {b, a}, else: {a, b}
      cols_tuple = List.to_tuple(cols)
      n = tuple_size(cols_tuple)
      init = List.duplicate(0, n + 1)

      rows
      |> Enum.reduce(init, fn line, prev ->
        lcs_row(line, cols_tuple, 1, n, prev, 0, [0])
      end)
      |> List.last()
    end
  end

  defp lcs_row(_line, _cols, j, n, _prev, _left, acc) when j > n, do: Enum.reverse(acc)

  defp lcs_row(line, cols, j, n, [prev_diag | [prev_above | _] = prev_rest], left, acc) do
    val =
      if elem(cols, j - 1) == line do
        prev_diag + 1
      else
        max(prev_above, left)
      end

    lcs_row(line, cols, j + 1, n, prev_rest, val, [val | acc])
  end

  defp ordered_common_lines(a, b) do
    counts_a = Enum.frequencies(a)
    counts_b = Enum.frequencies(b)

    b_index =
      b
      |> Enum.with_index()
      |> Enum.reduce(%{}, fn {line, idx}, acc ->
        if counts_b[line] == 1, do: Map.put(acc, line, idx), else: acc
      end)

    positions =
      Enum.flat_map(a, fn line ->
        if counts_a[line] == 1 and Map.has_key?(b_index, line), do: [b_index[line]], else: []
      end)

    lis_length(positions)
  end

  defp lis_length(positions) do
    tails =
      Enum.reduce(positions, :array.new(), fn pos, arr ->
        size = :array.size(arr)
        idx = binary_search_tails(arr, pos, 0, size)
        :array.set(idx, pos, arr)
      end)

    :array.size(tails)
  end

  defp binary_search_tails(_arr, _target, lo, hi) when lo >= hi, do: lo

  defp binary_search_tails(arr, target, lo, hi) do
    mid = div(lo + hi, 2)

    if :array.get(mid, arr) < target do
      binary_search_tails(arr, target, mid + 1, hi)
    else
      binary_search_tails(arr, target, lo, mid)
    end
  end

  def changed_span(before, after_str) when before == after_str, do: nil

  def changed_span(before, after_str) when is_binary(before) and is_binary(after_str) do
    b_chars = String.to_charlist(before)
    a_chars = String.to_charlist(after_str)
    b_len = length(b_chars)
    a_len = length(a_chars)
    max_len = min(b_len, a_len)
    prefix = common_prefix_len(b_chars, a_chars, 0, max_len)
    suffix = common_prefix_len(Enum.reverse(b_chars), Enum.reverse(a_chars), 0, max_len - prefix)
    %{start: prefix, end: a_len - suffix}
  end

  defp common_prefix_len([h | t1], [h | t2], acc, max_len) when acc < max_len do
    common_prefix_len(t1, t2, acc + 1, max_len)
  end

  defp common_prefix_len(_, _, acc, _), do: acc

  def add_change_span(spans, before, after_str) do
    case changed_span(before, after_str) do
      nil ->
        spans

      change ->
        b_len = String.length(before)
        a_len = String.length(after_str)
        before_end = b_len - (a_len - change.end)
        delta = a_len - b_len

        {out, merged} =
          Enum.reduce(spans, {[], change}, fn span, {acc, m} ->
            cond do
              span.end < change.start ->
                {[span | acc], m}

              span.start > before_end ->
                {[%{start: span.start + delta, end: span.end + delta} | acc], m}

              true ->
                new_m = %{
                  start: min(m.start, span.start),
                  end:
                    max(m.end, if(span.end > before_end, do: span.end + delta, else: change.end))
                }

                {acc, new_m}
            end
          end)

        [merged | out] |> Enum.sort_by(& &1.start)
    end
  end

  def render_edit_excerpt(_content, []), do: ""
  def render_edit_excerpt("", _spans), do: ""

  def render_edit_excerpt(content, spans) when is_binary(content) and is_list(spans) do
    lines = String.split(content, "\n")
    total_lines = length(lines)

    line_starts =
      lines
      |> Enum.reduce({[0], 0}, fn line, {acc, offset} ->
        next = offset + String.length(line) + 1
        {[next | acc], next}
      end)
      |> elem(0)
      |> tl()
      |> Enum.reverse()
      |> List.to_tuple()

    ranges =
      spans
      |> Enum.reduce([], fn span, acc ->
        first = line_at(line_starts, span.start)
        last = line_at(line_starts, max(span.start, span.end - 1))
        from = max(1, first - @edit_excerpt_context_lines)
        to = min(total_lines, last + @edit_excerpt_context_lines)

        case acc do
          [%{from: pf, to: pt} | rest] when from <= pt + 1 ->
            [%{from: pf, to: max(pt, to)} | rest]

          _ ->
            [%{from: from, to: to} | acc]
        end
      end)
      |> Enum.reverse()

    {rows, _budget, elided} =
      Enum.reduce(ranges, {[], @edit_excerpt_max_lines, []}, fn %{from: from, to: to},
                                                                {rows, budget, elided} ->
        cond do
          budget <= 0 ->
            label = if from == to, do: "#{from}", else: "#{from}-#{to}"
            {rows, budget, elided ++ [label]}

          true ->
            rows = if rows != [], do: rows ++ ["…"], else: rows
            size = to - from + 1

            if size <= budget do
              {rows ++ numbered_lines(lines, from, to), budget - size, elided}
            else
              head = max(1, ceil(budget / 2))
              tail = max(0, budget - head)
              gap_from = from + head
              gap_to = to - tail

              part =
                numbered_lines(lines, from, from + head - 1) ++
                  ["… (lines #{gap_from}-#{gap_to} not shown)"] ++
                  if(tail > 0, do: numbered_lines(lines, gap_to + 1, to), else: [])

              {rows ++ part, 0, elided}
            end
        end
      end)

    rows =
      if elided != [] do
        rows ++ ["… (also edited, not shown: lines #{Enum.join(elided, ", ")})"]
      else
        rows
      end

    Enum.join(rows, "\n")
  end

  defp line_at(line_starts, offset) do
    binary_search_line(line_starts, offset, 0, tuple_size(line_starts) - 1) + 1
  end

  defp binary_search_line(_starts, _offset, lo, hi) when lo >= hi, do: lo

  defp binary_search_line(starts, offset, lo, hi) do
    mid = div(lo + hi + 1, 2)

    if elem(starts, mid) <= offset do
      binary_search_line(starts, offset, mid, hi)
    else
      binary_search_line(starts, offset, lo, mid - 1)
    end
  end

  defp numbered_lines(lines, from, to) do
    for n <- from..to do
      text = Enum.at(lines, n - 1, "")

      if String.length(text) > @edit_excerpt_max_line_chars do
        extra = String.length(text) - @edit_excerpt_max_line_chars
        "#{n}: #{String.slice(text, 0, @edit_excerpt_max_line_chars)}… (+#{extra} chars)"
      else
        "#{n}: #{text}"
      end
    end
  end

  def render_small_file(content) when is_binary(content) do
    total = count_lines(content)

    if total == 0 or total > @write_echo_max_lines or
         String.length(content) > @write_echo_max_chars do
      nil
    else
      content |> String.split("\n") |> numbered_lines(1, total) |> Enum.join("\n")
    end
  end

  # ── Deferred Tool Catalog ────────────────────────────────────────────────

  def create_deferred_tool_catalog(opts) when is_map(opts) do
    available_fn = opts[:available] || opts["available"]
    initial = MapSet.new(opts[:initial_names] || opts["initialNames"] || [])
    loaded_init = opts[:loaded_names] || opts["loadedNames"] || []
    on_load = opts[:on_load] || opts["onLoad"]

    {:ok, agent} = Agent.start_link(fn -> Enum.uniq(loaded_init) end)

    available = fn ->
      available_fn.() |> Enum.reject(&(&1["name"] == "load_tools"))
    end

    loader = fn ->
      deferred = available.() |> Enum.reject(&MapSet.member?(initial, &1["name"]))

      summary =
        Enum.map_join(deferred, "; ", fn tool ->
          first =
            (tool["description"] || "")
            |> String.split(~r/\n|(?<=[.!?])\s/, parts: 2)
            |> List.first()
            |> to_string()
            |> String.slice(0, 160)

          "#{tool["name"]}: #{first}"
        end)

      %{
        "name" => "load_tools",
        "description" =>
          "Load additional tools by exact name before calling them. Loading only exposes their schemas; it does not run them. They remain available for later requests. Other tools: #{summary}",
        "parameters" => %{
          "type" => "object",
          "properties" => %{
            "names" => %{
              "type" => "array",
              "items" => %{"type" => "string"},
              "minItems" => 1,
              "description" =>
                "Exact tool names to load together, for example [\"git_push\", \"git_pull\"]."
            }
          },
          "required" => ["names"]
        },
        "execute" => fn input ->
          names = if is_map(input), do: input["names"] || input[:names], else: nil

          cond do
            not is_list(names) or names == [] or not Enum.all?(names, &is_binary/1) ->
              %{
                "error" =>
                  "names must be a nonempty array of exact tool names. Nothing was loaded."
              }

            true ->
              permitted = available.() |> Enum.map(& &1["name"]) |> MapSet.new()
              refused = Enum.reject(names, &MapSet.member?(permitted, &1))

              if refused != [] do
                %{
                  "error" =>
                    "Tools unavailable in the current mode: #{Enum.join(refused, ", ")}. Nothing was loaded."
                }
              else
                all_loaded =
                  Agent.get_and_update(agent, fn cur ->
                    next = cur ++ Enum.reject(names, &(&1 in cur))
                    {next, next}
                  end)

                if is_function(on_load, 1), do: on_load.(all_loaded)

                %{
                  "loaded" => Enum.uniq(names),
                  "message" => "Schemas loaded. Call these tools with their declared arguments."
                }
              end
          end
        end
      }
    end

    %{
      loader: loader,
      select: fn ->
        tools = available.()
        by_name = Map.new(tools, &{&1["name"], &1})
        loaded = Agent.get(agent, & &1)

        Enum.filter(tools, &MapSet.member?(initial, &1["name"])) ++
          [loader.()] ++
          Enum.flat_map(loaded, fn name ->
            case Map.get(by_name, name) do
              nil -> []
              tool -> if MapSet.member?(initial, name), do: [], else: [tool]
            end
          end)
      end,
      stop: fn -> if Process.alive?(agent), do: Agent.stop(agent) end
    }
  end

  # ── Local & Sandbox Execution Backends ───────────────────────────────────

  def create_local_backend(project_root) when is_binary(project_root) do
    root = Path.expand(project_root)

    %{
      project_root: root,
      host_fs: true,
      read_file: fn rel ->
        full = resolve_path(rel, root)
        File.read(full)
      end,
      write_file: fn rel, content ->
        full = resolve_path(rel, root)
        File.mkdir_p!(Path.dirname(full))
        File.write(full, content)
      end,
      delete_file: fn rel ->
        full = resolve_path(rel, root)
        File.rm_rf(full)
      end,
      read_dir: fn rel ->
        full = resolve_path(rel, root)

        case File.ls(full) do
          {:ok, names} ->
            entries =
              names
              |> Enum.sort()
              |> Enum.map(fn n ->
                p = Path.join(full, n)
                type = if File.dir?(p), do: "directory", else: "file"
                %{"name" => n, "type" => type}
              end)

            {:ok, entries}

          err ->
            err
        end
      end,
      exec: fn command, opts ->
        cwd = opts[:cwd] || root
        timeout = opts[:timeout] || 120_000

        task =
          Task.async(fn ->
            System.cmd("sh", ["-c", command], cd: cwd, stderr_to_stdout: false)
          end)

        case Task.yield(task, timeout) || Task.shutdown(task, :brutal_kill) do
          {:ok, {stdout, code}} ->
            %{"stdout" => stdout, "stderr" => "", "exitCode" => code}

          nil ->
            %{
              "stdout" => "",
              "stderr" => "Command timed out after #{timeout}ms",
              "exitCode" => 124
            }
        end
      end
    }
  end

  def create_sandbox_backend(sandbox, project_root \\ "/workspace") when is_map(sandbox) do
    %{
      project_root: project_root,
      host_fs: false,
      read_file: fn rel -> sandbox[:read_file].(resolve_path(rel, project_root)) end,
      write_file: fn rel, content ->
        sandbox[:write_file].(resolve_path(rel, project_root), content)
      end,
      delete_file: fn rel -> sandbox[:delete_file].(resolve_path(rel, project_root)) end,
      read_dir: fn rel -> sandbox[:read_dir].(resolve_path(rel, project_root)) end,
      exec: fn command, opts ->
        cwd = opts[:cwd] || project_root
        full_cmd = "cd #{shell_quote(cwd)} && #{command}"
        sandbox[:exec].(full_cmd, opts)
      end
    }
  end

  # ── Skill Discovery & Agent Prompt ───────────────────────────────────────

  def discover_skills(backend) when is_map(backend) do
    dirs = [".agents/skills", ".claude/skills"]

    {entries, _seen} =
      Enum.reduce(dirs, {[], MapSet.new()}, fn base_dir, {acc, seen} ->
        case backend.read_dir.(base_dir) do
          {:ok, items} ->
            Enum.reduce(items, {acc, seen}, fn item, {a, s} ->
              if item["type"] == "directory" do
                dir_name = item["name"]
                skill_path = "#{base_dir}/#{dir_name}/SKILL.md"

                case backend.read_file.(skill_path) do
                  {:ok, content} ->
                    {name, desc} = parse_skill_frontmatter(content, dir_name)

                    if MapSet.member?(s, name) do
                      {a, s}
                    else
                      entry = %{"name" => name, "description" => desc, "path" => skill_path}
                      {a ++ [entry], MapSet.put(s, name)}
                    end

                  _ ->
                    {a, s}
                end
              else
                {a, s}
              end
            end)

          _ ->
            {acc, seen}
        end
      end)

    entries
  end

  defp parse_skill_frontmatter(content, fallback_name) do
    case Regex.run(~r/\A---\r?\n([\s\S]*?)\r?\n---/, content) do
      [_, fm] ->
        name = extract_fm_field(fm, "name") || fallback_name
        desc = extract_fm_field(fm, "description") || first_heading(content) || ""
        {name, desc}

      _ ->
        {fallback_name, first_heading(content) || ""}
    end
  end

  defp extract_fm_field(fm, key) do
    case Regex.run(~r/^#{key}:\s*(.+)$/m, fm) do
      [_, val] -> val |> String.trim() |> String.trim("\"") |> String.trim("'")
      _ -> nil
    end
  end

  defp first_heading(content) do
    case Regex.run(~r/^#\s+(.+)$/m, content) do
      [_, h] -> String.trim(h)
      _ -> nil
    end
  end

  def build_agent_prompt(ctx) when is_map(ctx) do
    sections = []

    sections =
      if ctx["projectName"] || ctx[:project_name] do
        sections ++ ["Project: #{ctx["projectName"] || ctx[:project_name]}"]
      else
        sections
      end

    sections =
      if ctx["projectRoot"] || ctx[:project_root] do
        sections ++ ["Workspace root: #{ctx["projectRoot"] || ctx[:project_root]}"]
      else
        sections
      end

    skills = ctx["skills"] || ctx[:skills] || []

    sections =
      if skills != [] do
        lines =
          Enum.map_join(skills, "\n", fn s ->
            "- #{s["name"]}: #{s["description"]}"
          end)

        sections ++ ["Available skills:\n#{lines}"]
      else
        sections
      end

    extra = ctx["instructions"] || ctx[:instructions]

    sections =
      if is_binary(extra) and extra != "", do: sections ++ [extra], else: sections

    Enum.join(sections, "\n\n")
  end

  # ── Tool Builder ─────────────────────────────────────────────────────────

  def build_tools(backend, config \\ %{}) when is_map(backend) and is_map(config) do
    include = config[:include] || config["include"]
    exclude = MapSet.new(config[:exclude] || config["exclude"] || [])
    path_guards = Map.get(config, :path_guards, Map.get(config, "pathGuards", true))
    redact = Map.get(config, :redact_secrets, Map.get(config, "redactSecrets", true))

    block_cmds =
      Map.get(config, :block_dangerous_commands, Map.get(config, "blockDangerousCommands", false))

    exec_timeout = Map.get(config, :exec_timeout_ms, Map.get(config, "execTimeoutMs", 120_000))

    schemas = tool_schemas()

    names =
      tool_names()
      |> then(fn list ->
        if is_list(include), do: Enum.filter(list, &(&1 in include)), else: list
      end)
      |> Enum.reject(&MapSet.member?(exclude, &1))

    opts = %{
      path_guards: path_guards,
      redact_secrets: redact,
      block_dangerous_commands: block_cmds,
      exec_timeout_ms: exec_timeout
    }

    Enum.map(names, fn name ->
      schema = Map.fetch!(schemas, name)
      impl = build_tool_impl(name, backend, opts)
      Map.put(schema, "execute", guard_tool_execute(schema, impl))
    end)
  end

  defp check_path(path, backend, %{path_guards: true}) do
    if is_outside_root?(path, backend.project_root) do
      {:error, "Path '#{path}' is outside the project root '#{backend.project_root}'."}
    else
      :ok
    end
  end

  defp check_path(_path, _backend, _opts), do: :ok

  defp build_tool_impl("list_files", backend, opts) do
    fn input ->
      rel = input["path"] || "."

      with :ok <- check_path(rel, backend, opts),
           {:ok, entries} <- backend.read_dir.(rel) do
        %{"path" => rel, "entries" => entries}
      else
        {:error, msg} when is_binary(msg) -> %{"error" => msg}
        {:error, _} -> %{"error" => "No such directory: #{rel}"}
      end
    end
  end

  defp build_tool_impl("read_file", backend, opts) do
    fn input ->
      cond do
        is_list(input["paths"]) and input["paths"] != [] ->
          paths = Enum.take(input["paths"], @max_batch_read_files)

          {files, _remaining} =
            Enum.reduce(paths, {[], @max_read_return_chars}, fn p, {acc, budget} ->
              case read_single_file(p, input, backend, opts) do
                %{"error" => _} = err ->
                  {acc ++ [Map.put(err, "path", p)], budget}

                %{"content" => content} = res ->
                  len = String.length(content)

                  if len <= budget do
                    {acc ++ [res], budget - len}
                  else
                    {acc ++
                       [%{"path" => p, "notReturned" => true, "totalLines" => res["totalLines"]}],
                     budget}
                  end
              end
            end)

          %{"files" => files}

        is_binary(input["path"]) and input["path"] != "" ->
          read_single_file(input["path"], input, backend, opts)

        true ->
          %{"error" => "read_file requires either 'path' or 'paths'."}
      end
    end
  end

  defp build_tool_impl("write_file", backend, opts) do
    fn input ->
      path = input["path"]
      content = input["content"]
      intentional = input["intentional_redaction_placeholder"] == true

      with :ok <- check_path(path, backend, opts) do
        if byte_size(content) > @max_write_size do
          %{"error" => "Content exceeds maximum write size of #{@max_write_size} bytes."}
        else
          prev =
            case backend.read_file.(path) do
              {:ok, data} -> data
              _ -> ""
            end

          if not intentional and added_redaction_mask?(content, prev) do
            %{
              "error" =>
                "Refused to write newly added [REDACTED] placeholder into #{path}. Pass intentional_redaction_placeholder: true if literal [REDACTED] is intended."
            }
          else
            case backend.write_file.(path, content) do
              :ok ->
                diff = diff_line_count(prev, content)
                total = count_lines(content)
                excerpt = render_small_file(content)

                base = %{
                  "path" => path,
                  "ok" => true,
                  "diff" => diff,
                  "totalLines" => total
                }

                if excerpt, do: Map.put(base, "excerpt", excerpt), else: base

              {:error, reason} ->
                %{"error" => "Failed to write #{path}: #{inspect(reason)}"}
            end
          end
        end
      else
        {:error, msg} -> %{"error" => msg}
      end
    end
  end

  defp build_tool_impl("edit_file", backend, opts) do
    fn input ->
      path = input["path"]
      intentional = input["intentional_redaction_placeholder"] == true
      has_batch = is_list(input["replacements"]) and input["replacements"] != []
      has_single = is_binary(input["old_string"]) or is_binary(input["new_string"])

      cond do
        has_batch and has_single ->
          %{
            "error" =>
              "edit_file accepts either replacements[] OR top-level old_string/new_string, never both."
          }

        not has_batch and not has_single ->
          %{"error" => "edit_file requires replacements[] or old_string/new_string."}

        true ->
          repls =
            if has_batch do
              input["replacements"]
            else
              [
                %{
                  "old_string" => input["old_string"],
                  "new_string" => input["new_string"],
                  "replace_all" => input["replace_all"] == true
                }
              ]
            end

          with :ok <- check_path(path, backend, opts),
               {:ok, original} <- backend.read_file.(path) do
            apply_replacements(path, original, repls, intentional, backend)
          else
            {:error, msg} when is_binary(msg) -> %{"error" => msg}
            {:error, reason} -> %{"error" => "Failed to read #{path}: #{inspect(reason)}"}
          end
      end
    end
  end

  defp build_tool_impl("search_files", backend, opts) do
    fn input ->
      pattern = input["pattern"]
      rel = input["path"] || "."
      include = input["include"]

      with :ok <- check_path(rel, backend, opts) do
        base = resolve_path(rel, backend.project_root)
        matches = search_dir(base, backend.project_root, pattern, include)

        %{
          "pattern" => pattern,
          "path" => rel,
          "matches" => Enum.take(matches, @max_search_results)
        }
      else
        {:error, msg} -> %{"error" => msg}
      end
    end
  end

  defp build_tool_impl("find_files", backend, opts) do
    fn input ->
      pattern = input["pattern"]
      rel = input["path"] || "."

      with :ok <- check_path(rel, backend, opts) do
        base = resolve_path(rel, backend.project_root)
        globs = expand_brace_glob(pattern)
        files = find_matching_files(base, backend.project_root, globs)
        %{"pattern" => pattern, "path" => rel, "files" => Enum.take(files, @max_find_results)}
      else
        {:error, msg} -> %{"error" => msg}
      end
    end
  end

  defp build_tool_impl("create_directory", backend, opts) do
    fn input ->
      path = input["path"]

      with :ok <- check_path(path, backend, opts) do
        full = resolve_path(path, backend.project_root)
        File.mkdir_p!(full)
        %{"path" => path, "ok" => true}
      else
        {:error, msg} -> %{"error" => msg}
      end
    end
  end

  defp build_tool_impl("rename_file", backend, opts) do
    fn input ->
      old_p = input["old_path"]
      new_p = input["new_path"]

      with :ok <- check_path(old_p, backend, opts),
           :ok <- check_path(new_p, backend, opts) do
        src = resolve_path(old_p, backend.project_root)
        dst = resolve_path(new_p, backend.project_root)
        File.mkdir_p!(Path.dirname(dst))

        case File.rename(src, dst) do
          :ok -> %{"old_path" => old_p, "new_path" => new_p, "ok" => true}
          {:error, reason} -> %{"error" => "Failed to rename #{old_p}: #{inspect(reason)}"}
        end
      else
        {:error, msg} -> %{"error" => msg}
      end
    end
  end

  defp build_tool_impl("delete_file", backend, opts) do
    fn input ->
      path = input["path"]

      with :ok <- check_path(path, backend, opts) do
        case backend.delete_file.(path) do
          {:ok, _} -> %{"path" => path, "ok" => true}
          :ok -> %{"path" => path, "ok" => true}
          {:error, reason, _} -> %{"error" => "Failed to delete #{path}: #{inspect(reason)}"}
          {:error, reason} -> %{"error" => "Failed to delete #{path}: #{inspect(reason)}"}
        end
      else
        {:error, msg} -> %{"error" => msg}
      end
    end
  end

  defp build_tool_impl("exec_command", backend, opts) do
    fn input ->
      cmd = input["command"]

      blocked = if opts.block_dangerous_commands, do: check_blocked_command(cmd), else: nil

      if blocked do
        %{"error" => blocked, "exitCode" => 1}
      else
        cwd =
          if is_binary(input["cwd"]) and input["cwd"] != "" do
            resolve_path(input["cwd"], backend.project_root)
          else
            backend.project_root
          end

        timeout = input["timeout"] || opts.exec_timeout_ms
        res = backend.exec.(cmd, cwd: cwd, timeout: timeout)

        stdout =
          res["stdout"]
          |> to_string()
          |> strip_control_chars()
          |> then(&if(opts.redact_secrets, do: redact_secrets(&1), else: &1))

        stderr =
          res["stderr"]
          |> to_string()
          |> strip_control_chars()
          |> then(&if(opts.redact_secrets, do: redact_secrets(&1), else: &1))

        %{
          "stdout" => stdout,
          "stderr" => stderr,
          "exitCode" => res["exitCode"] || 0
        }
      end
    end
  end

  defp build_tool_impl("wait_for_task", _backend, _opts) do
    fn input ->
      %{"taskId" => input["taskId"], "status" => "unknown"}
    end
  end

  defp build_tool_impl("save_plan", backend, opts) do
    fn input ->
      name = input["name"]
      content = input["content"]
      packages = input["packages"] || []

      if not Regex.match?(~r/^\s*[-*] \[[ xX]\]/m, content) do
        %{"error" => "Plan content must contain a markdown checklist (e.g. '- [ ] ...')."}
      else
        slug =
          name
          |> String.downcase()
          |> String.replace(~r/[^a-z0-9]+/, "-")
          |> String.trim("-")

        date = Date.utc_today() |> Date.to_iso8601()

        existing =
          case backend.read_dir.(".agents/plans") do
            {:ok, entries} -> length(entries)
            _ -> 0
          end

        num = String.pad_leading(Integer.to_string(existing + 1), 2, "0")
        rel = ".agents/plans/#{num}-#{slug}-#{date}.md"

        with :ok <- check_path(rel, backend, opts),
             :ok <- backend.write_file.(rel, content) do
          %{
            "path" => rel,
            "ok" => true,
            "content" => content,
            "name" => name,
            "packages" => packages
          }
        else
          {:error, msg} -> %{"error" => to_string(msg)}
        end
      end
    end
  end

  defp build_tool_impl("load_skill", backend, _opts) do
    fn input ->
      name = input["name"]

      candidates =
        if String.contains?(name, "/") do
          [name]
        else
          [".agents/skills/#{name}/SKILL.md", ".claude/skills/#{name}/SKILL.md"]
        end

      case Enum.find_value(candidates, fn p ->
             case backend.read_file.(p) do
               {:ok, content} -> {p, content}
               _ -> nil
             end
           end) do
        {path, content} ->
          %{"name" => name, "path" => path, "content" => content}

        nil ->
          %{
            "error" =>
              "Skill '#{name}' not found. Searched .agents/skills/#{name}/SKILL.md and .claude/skills/#{name}/SKILL.md"
          }
      end
    end
  end

  defp read_single_file(path, input, backend, opts) do
    with :ok <- check_path(path, backend, opts),
         {:ok, raw} <- backend.read_file.(path) do
      if byte_size(raw) > @max_read_size do
        %{"error" => "File #{path} exceeds maximum read size of #{@max_read_size} bytes."}
      else
        cleaned =
          raw
          |> strip_control_chars()
          |> then(fn txt ->
            cond do
              not opts.redact_secrets -> txt
              is_env_file_path?(path) -> redact_secrets(txt)
              true -> redact_secrets_in_code(txt)
            end
          end)

        lines = if cleaned == "", do: [], else: String.split(cleaned, "\n")
        total = length(lines)
        offset = input["offset"]
        limit = input["limit"]

        {slice_text, effective_offset} =
          if is_number(offset) or is_number(limit) do
            off =
              cond do
                is_number(offset) and offset < 0 -> max(1, total + trunc(offset) + 1)
                is_number(offset) and offset > 0 -> trunc(offset)
                true -> 1
              end

            lim = if is_number(limit) and limit > 0, do: trunc(limit), else: total
            {lines |> Enum.slice(off - 1, lim) |> Enum.join("\n"), off}
          else
            {cleaned, 1}
          end

        %{
          "path" => path,
          "content" => slice_text,
          "totalLines" => total,
          "offset" => effective_offset
        }
      end
    else
      {:error, msg} when is_binary(msg) -> %{"error" => msg}
      {:error, _} -> %{"error" => "No such file: #{path}"}
    end
  end

  defp apply_replacements(path, original, repls, intentional, backend) do
    result =
      Enum.reduce_while(repls, {:ok, original, [], 0}, fn repl, {:ok, cur, spans, applied} ->
        old_s = repl["old_string"]
        new_s = repl["new_string"]
        replace_all = repl["replace_all"] == true

        cond do
          not is_binary(old_s) or not is_binary(new_s) ->
            {:halt, {:error, "Each replacement must have string old_string and new_string."}}

          not intentional and added_redaction_mask?(new_s, old_s) ->
            {:halt,
             {:error,
              "Refused to introduce [REDACTED] placeholder in #{path}. Pass intentional_redaction_placeholder: true if intended."}}

          true ->
            occurrences = length(:binary.matches(cur, old_s))

            cond do
              occurrences == 0 ->
                {:halt, {:error, "old_string not found in #{path}."}}

              occurrences > 1 and not replace_all ->
                {:halt,
                 {:error,
                  "old_string matched #{occurrences} times in #{path}; set replace_all: true or provide more context."}}

              true ->
                next =
                  if replace_all do
                    String.replace(cur, old_s, new_s)
                  else
                    String.replace(cur, old_s, new_s, global: false)
                  end

                next_spans = add_change_span(spans, cur, next)
                {:cont, {:ok, next, next_spans, applied + 1}}
            end
        end
      end)

    case result do
      {:ok, final, spans, applied} ->
        case backend.write_file.(path, final) do
          :ok ->
            excerpt = render_edit_excerpt(final, spans)

            base = %{
              "path" => path,
              "ok" => true,
              "replacementsApplied" => applied,
              "totalLines" => count_lines(final)
            }

            if excerpt != "", do: Map.put(base, "excerpt", excerpt), else: base

          {:error, reason} ->
            %{"error" => "Failed to write #{path}: #{inspect(reason)}"}
        end

      {:error, msg} ->
        %{"error" => msg}
    end
  end

  defp search_dir(dir, root, pattern, include) do
    regex =
      case Regex.compile(pattern) do
        {:ok, r} -> r
        {:error, _} -> Regex.compile!(Regex.escape(pattern))
      end

    include_regex = if is_binary(include) and include != "", do: glob_to_regex(include), else: nil

    walk_files(dir)
    |> Enum.flat_map(fn full ->
      rel = Path.relative_to(full, root)

      if include_regex == nil or Regex.match?(include_regex, Path.basename(full)) or
           Regex.match?(include_regex, rel) do
        case File.read(full) do
          {:ok, data} ->
            if String.valid?(data) do
              data
              |> String.split("\n")
              |> Enum.with_index(1)
              |> Enum.flat_map(fn {line, idx} ->
                if Regex.match?(regex, line) do
                  [%{"file" => rel, "line" => idx, "content" => line}]
                else
                  []
                end
              end)
            else
              []
            end

          _ ->
            []
        end
      else
        []
      end
    end)
  end

  defp find_matching_files(dir, root, globs) do
    regexes = Enum.map(globs, &glob_to_regex/1)

    walk_files(dir)
    |> Enum.map(&Path.relative_to(&1, root))
    |> Enum.filter(fn rel ->
      base = Path.basename(rel)
      Enum.any?(regexes, fn r -> Regex.match?(r, base) or Regex.match?(r, rel) end)
    end)
    |> Enum.sort()
  end

  defp walk_files(dir) do
    cond do
      File.regular?(dir) ->
        [dir]

      File.dir?(dir) ->
        case File.ls(dir) do
          {:ok, entries} ->
            entries
            |> Enum.reject(&(&1 in @default_search_excluded_dirs))
            |> Enum.flat_map(fn e -> walk_files(Path.join(dir, e)) end)

          _ ->
            []
        end

      true ->
        []
    end
  end

  def expand_brace_glob(pattern) when is_binary(pattern) do
    case Regex.run(~r/^(.*)\{([^{}]+)\}(.*)$/, pattern) do
      [_, pre, body, post] ->
        body
        |> String.split(",")
        |> Enum.take(@max_brace_glob_alternatives)
        |> Enum.map(&(pre <> &1 <> post))

      _ ->
        [pattern]
    end
  end

  defp glob_to_regex(glob) do
    escaped =
      glob
      |> Regex.escape()
      |> String.replace("\\*\\*", ".*")
      |> String.replace("\\*", "[^/]*")
      |> String.replace("\\?", ".")

    Regex.compile!("^" <> escaped <> "$")
  end
end
