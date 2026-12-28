defmodule Molecule.AiWorkflowEngine do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-workflow-engine`.

  Embeddable trigger/condition/action/delay/http/ai_prompt workflow runner
  with safe recursive-descent expression evaluation (no eval).
  """

  @blocked_props MapSet.new(["__proto__", "constructor", "prototype"])

  def create_workflow_engine(opts) when is_map(opts) do
    triggers = opts[:triggers] || opts["triggers"] || %{}
    actions = opts[:actions] || opts["actions"] || %{}
    custom_eval = opts[:condition_evaluator] || opts["conditionEvaluator"]

    %{
      execute: fn definition ->
        execute(definition, triggers, actions, custom_eval)
      end
    }
  end

  def execute(definition, triggers, actions, custom_eval \\ nil) do
    trigger_name = definition["trigger"]
    trigger_fn = Map.get(triggers, trigger_name)

    if not is_function(trigger_fn, 1) do
      %{
        "ok" => false,
        "context" => %{},
        "trace" => [
          %{
            "index" => -1,
            "type" => "condition",
            "outcome" => "errored",
            "error" => "Unknown trigger: #{trigger_name}"
          }
        ]
      }
    else
      ctx0 = Map.merge(%{}, definition["triggerInput"] || %{})

      try do
        trigger_out = trigger_fn.(ctx0)
        ctx = if is_map(trigger_out), do: Map.merge(ctx0, trigger_out), else: ctx0
        steps = definition["steps"] || []
        run_steps(steps, 0, ctx, [], actions, custom_eval)
      rescue
        e ->
          %{
            "ok" => false,
            "context" => ctx0,
            "trace" => [
              %{
                "index" => -1,
                "type" => "condition",
                "outcome" => "errored",
                "error" => Exception.message(e)
              }
            ]
          }
      end
    end
  end

  defp run_steps([], _idx, ctx, trace, _actions, _custom_eval) do
    %{"ok" => true, "context" => ctx, "trace" => Enum.reverse(trace)}
  end

  defp run_steps([step | rest], idx, ctx, trace, actions, custom_eval) do
    type = step["type"]

    try do
      case type do
        "condition" ->
          ok =
            if is_function(custom_eval, 2) do
              !!custom_eval.(step["expression"] || "", ctx)
            else
              safe_evaluate_condition(step["expression"] || "", ctx)
            end

          entry = %{
            "index" => idx,
            "type" => "condition",
            "outcome" => if(ok, do: "executed", else: "skipped")
          }

          if ok do
            run_steps(rest, idx + 1, ctx, [entry | trace], actions, custom_eval)
          else
            %{"ok" => true, "context" => ctx, "trace" => Enum.reverse([entry | trace])}
          end

        "delay" ->
          ms = step["ms"] || 0
          if is_integer(ms) and ms > 0, do: Process.sleep(ms)
          entry = %{"index" => idx, "type" => "delay", "outcome" => "executed"}
          run_steps(rest, idx + 1, ctx, [entry | trace], actions, custom_eval)

        "action" ->
          action_name = step["action"]
          action_fn = Map.get(actions, action_name)

          if not is_function(action_fn, 1) do
            raise "Unknown action: #{action_name}"
          end

          params = resolve_templates(step["params"] || %{}, ctx)
          res = action_fn.(params)
          next_ctx = if step["output"], do: set_context_path(ctx, step["output"], res), else: ctx
          entry = %{"index" => idx, "type" => "action", "outcome" => "executed"}
          run_steps(rest, idx + 1, next_ctx, [entry | trace], actions, custom_eval)

        "http" ->
          url = resolve_templates(step["url"] || "", ctx)
          method = step["method"] || "GET"
          headers = if step["headers"], do: resolve_templates(step["headers"], ctx), else: %{}
          params = if step["params"], do: resolve_templates(step["params"], ctx), else: nil
          body = if step["body"], do: resolve_templates(step["body"], ctx), else: nil

          req_opts =
            %{"method" => method, "headers" => headers}
            |> then(&if(params, do: Map.put(&1, "params", params), else: &1))
            |> then(&if(body, do: Map.put(&1, "data", body), else: &1))

          resp = Molecule.HTTP.request(url, req_opts)

          status = resp["status"] || resp[:status] || 200

          if status < 200 or status >= 300 do
            raise "HTTP request failed with status #{status}"
          end

          out_val = %{
            "status" => status,
            "statusText" => resp["statusText"] || resp[:status_text] || "",
            "headers" => resp["headers"] || resp[:headers] || %{},
            "data" => resp["data"] || resp[:data]
          }

          next_ctx =
            if step["output"], do: set_context_path(ctx, step["output"], out_val), else: ctx

          entry = %{"index" => idx, "type" => "http", "outcome" => "executed"}
          run_steps(rest, idx + 1, next_ctx, [entry | trace], actions, custom_eval)

        "ai_prompt" ->
          if not Molecule.AI.has_provider?() do
            raise "No AI provider bonded — ai_prompt step requires one"
          end

          {mod, ref} = Molecule.AI.provider!()
          prompt = resolve_templates(step["prompt"] || "", ctx)

          text =
            mod.chat(ref, %{messages: [%{role: "user", content: prompt}]})
            |> Enum.reduce([], fn
              %{type: "text", content: c}, acc -> [c | acc]
              %{"type" => "text", "content" => c}, acc -> [c | acc]
              %{type: "error", message: m}, _ -> raise to_string(m)
              %{"type" => "error", "message" => m}, _ -> raise to_string(m)
              _, acc -> acc
            end)
            |> Enum.reverse()
            |> IO.iodata_to_binary()

          next_ctx = if step["output"], do: set_context_path(ctx, step["output"], text), else: ctx
          entry = %{"index" => idx, "type" => "ai_prompt", "outcome" => "executed"}
          run_steps(rest, idx + 1, next_ctx, [entry | trace], actions, custom_eval)

        other ->
          raise "Unsupported step type: #{other}"
      end
    rescue
      e ->
        entry = %{
          "index" => idx,
          "type" => type,
          "outcome" => "errored",
          "error" => Exception.message(e)
        }

        %{"ok" => false, "context" => ctx, "trace" => Enum.reverse([entry | trace])}
    end
  end

  # ── Template interpolation ───────────────────────────────────────────────

  def resolve_templates(value, ctx) when is_binary(value) do
    Regex.replace(~r/\$\{\$\.([^}]+)\}/, value, fn _, path ->
      case get_context_path(ctx, String.trim(path)) do
        nil -> ""
        :undefined -> ""
        v when is_binary(v) -> v
        v -> to_string(v)
      end
    end)
  end

  def resolve_templates(list, ctx) when is_list(list) do
    Enum.map(list, &resolve_templates(&1, ctx))
  end

  def resolve_templates(map, ctx) when is_map(map) do
    Map.new(map, fn {k, v} -> {k, resolve_templates(v, ctx)} end)
  end

  def resolve_templates(other, _ctx), do: other

  def get_context_path(ctx, path) when is_map(ctx) and is_binary(path) do
    path
    |> String.split(".")
    |> Enum.reduce_while(ctx, fn seg, acc ->
      cond do
        MapSet.member?(@blocked_props, seg) ->
          {:halt, :undefined}

        is_map(acc) and Map.has_key?(acc, seg) ->
          {:cont, Map.get(acc, seg)}

        true ->
          {:halt, :undefined}
      end
    end)
  end

  def set_context_path(ctx, path, value) when is_map(ctx) and is_binary(path) do
    segs = String.split(path, ".")
    put_nested(ctx, segs, value)
  end

  defp put_nested(map, [last], value) do
    if MapSet.member?(@blocked_props, last), do: map, else: Map.put(map, last, value)
  end

  defp put_nested(map, [head | tail], value) do
    if MapSet.member?(@blocked_props, head) do
      map
    else
      child =
        case Map.get(map, head) do
          m when is_map(m) -> m
          _ -> %{}
        end

      Map.put(map, head, put_nested(child, tail, value))
    end
  end

  # ── Safe recursive-descent condition evaluator ───────────────────────────

  def safe_evaluate_condition(expression, context)
      when is_binary(expression) and is_map(context) do
    try do
      tokens = tokenize(expression, [])
      {val, rest} = parse_or(tokens, context)
      if rest != [], do: false, else: truthy?(val)
    rescue
      _ -> false
    catch
      _ -> false
    end
  end

  def safe_evaluate_condition(_, _), do: false

  defp tokenize("", acc), do: Enum.reverse(acc)

  defp tokenize(<<c, rest::binary>>, acc) when c in [?\s, ?\t, ?\n, ?\r] do
    tokenize(rest, acc)
  end

  defp tokenize("===" <> rest, acc), do: tokenize(rest, [{:op, "==="} | acc])
  defp tokenize("!==" <> rest, acc), do: tokenize(rest, [{:op, "!=="} | acc])
  defp tokenize("==" <> rest, acc), do: tokenize(rest, [{:op, "=="} | acc])
  defp tokenize("!=" <> rest, acc), do: tokenize(rest, [{:op, "!="} | acc])
  defp tokenize(">=" <> rest, acc), do: tokenize(rest, [{:op, ">="} | acc])
  defp tokenize("<=" <> rest, acc), do: tokenize(rest, [{:op, "<="} | acc])
  defp tokenize("&&" <> rest, acc), do: tokenize(rest, [{:op, "&&"} | acc])
  defp tokenize("||" <> rest, acc), do: tokenize(rest, [{:op, "||"} | acc])
  defp tokenize(">" <> rest, acc), do: tokenize(rest, [{:op, ">"} | acc])
  defp tokenize("<" <> rest, acc), do: tokenize(rest, [{:op, "<"} | acc])
  defp tokenize("!" <> rest, acc), do: tokenize(rest, [{:op, "!"} | acc])
  defp tokenize("-" <> rest, acc), do: tokenize(rest, [{:op, "-"} | acc])
  defp tokenize("(" <> rest, acc), do: tokenize(rest, [:lparen | acc])
  defp tokenize(")" <> rest, acc), do: tokenize(rest, [:rparen | acc])
  defp tokenize("[" <> rest, acc), do: tokenize(rest, [:lbracket | acc])
  defp tokenize("]" <> rest, acc), do: tokenize(rest, [:rbracket | acc])
  defp tokenize("." <> rest, acc), do: tokenize(rest, [:dot | acc])
  defp tokenize("$" <> rest, acc), do: tokenize(rest, [:dollar | acc])

  defp tokenize(<<q, rest::binary>>, acc) when q in [?', ?"] do
    {str, rem_str} = read_string(rest, q, [])
    tokenize(rem_str, [{:string, str} | acc])
  end

  defp tokenize(<<c, _::binary>> = s, acc) when c in ?0..?9 do
    case Regex.run(~r/^(\d+(?:\.\d+)?)(.*)$/s, s) do
      [_, num_str, rest] ->
        num =
          if String.contains?(num_str, "."),
            do: String.to_float(num_str),
            else: String.to_integer(num_str)

        tokenize(rest, [{:number, num} | acc])

      _ ->
        throw(:lex_error)
    end
  end

  defp tokenize(<<c, _::binary>> = s, acc) when c in ?a..?z or c in ?A..?Z or c == ?_ do
    case Regex.run(~r/^([A-Za-z_][A-Za-z0-9_]*)(.*)$/s, s) do
      [_, ident, rest] ->
        tok =
          case ident do
            "true" -> {:bool, true}
            "false" -> {:bool, false}
            "null" -> {:null, nil}
            "undefined" -> {:undef, :undefined}
            _ -> {:ident, ident}
          end

        tokenize(rest, [tok | acc])

      _ ->
        throw(:lex_error)
    end
  end

  defp tokenize(_, _), do: throw(:lex_error)

  defp read_string(<<q, rest::binary>>, q, acc),
    do: {IO.iodata_to_binary(Enum.reverse(acc)), rest}

  defp read_string(<<"\\n", rest::binary>>, q, acc), do: read_string(rest, q, ["\n" | acc])
  defp read_string(<<"\\t", rest::binary>>, q, acc), do: read_string(rest, q, ["\t" | acc])
  defp read_string(<<"\\r", rest::binary>>, q, acc), do: read_string(rest, q, ["\r" | acc])
  defp read_string(<<"\\\\", rest::binary>>, q, acc), do: read_string(rest, q, ["\\" | acc])
  defp read_string(<<"\\", c, rest::binary>>, q, acc), do: read_string(rest, q, [<<c>> | acc])
  defp read_string(<<c, rest::binary>>, q, acc), do: read_string(rest, q, [<<c>> | acc])
  defp read_string("", _, _), do: throw(:unterminated_string)

  defp parse_or(tokens, ctx) do
    {left, rest} = parse_and(tokens, ctx)
    parse_or_tail(left, rest, ctx)
  end

  defp parse_or_tail(left, [{:op, "||"} | rest], ctx) do
    {right, rest2} = parse_and(rest, ctx)
    val = if truthy?(left), do: left, else: right
    parse_or_tail(val, rest2, ctx)
  end

  defp parse_or_tail(left, rest, _ctx), do: {left, rest}

  defp parse_and(tokens, ctx) do
    {left, rest} = parse_eq(tokens, ctx)
    parse_and_tail(left, rest, ctx)
  end

  defp parse_and_tail(left, [{:op, "&&"} | rest], ctx) do
    {right, rest2} = parse_eq(rest, ctx)
    val = if truthy?(left), do: right, else: left
    parse_and_tail(val, rest2, ctx)
  end

  defp parse_and_tail(left, rest, _ctx), do: {left, rest}

  defp parse_eq(tokens, ctx) do
    {left, rest} = parse_rel(tokens, ctx)
    parse_eq_tail(left, rest, ctx)
  end

  defp parse_eq_tail(left, [{:op, op} | rest], ctx) when op in ["===", "!==", "==", "!="] do
    {right, rest2} = parse_rel(rest, ctx)

    res =
      case op do
        "===" -> strict_eq(left, right)
        "!==" -> not strict_eq(left, right)
        "==" -> loose_eq(left, right)
        "!=" -> not loose_eq(left, right)
      end

    parse_eq_tail(res, rest2, ctx)
  end

  defp parse_eq_tail(left, rest, _ctx), do: {left, rest}

  defp parse_rel(tokens, ctx) do
    {left, rest} = parse_unary(tokens, ctx)
    parse_rel_tail(left, rest, ctx)
  end

  defp parse_rel_tail(left, [{:op, op} | rest], ctx) when op in [">=", "<=", ">", "<"] do
    {right, rest2} = parse_unary(rest, ctx)
    res = compare_rel(op, left, right)
    parse_rel_tail(res, rest2, ctx)
  end

  defp parse_rel_tail(left, rest, _ctx), do: {left, rest}

  defp parse_unary([{:op, "!"} | rest], ctx) do
    {v, rest2} = parse_unary(rest, ctx)
    {not truthy?(v), rest2}
  end

  defp parse_unary([{:op, "-"} | rest], ctx) do
    {v, rest2} = parse_unary(rest, ctx)
    if is_number(v), do: {-v, rest2}, else: throw(:bad_unary_minus)
  end

  defp parse_unary(tokens, ctx), do: parse_primary(tokens, ctx)

  defp parse_primary([:lparen | rest], ctx) do
    {val, rest2} = parse_or(rest, ctx)

    case rest2 do
      [:rparen | rest3] -> {val, rest3}
      _ -> throw(:missing_rparen)
    end
  end

  defp parse_primary([:dollar | rest], ctx) do
    parse_member(ctx, rest, ctx)
  end

  defp parse_primary([{:number, n} | rest], _ctx), do: {n, rest}
  defp parse_primary([{:string, s} | rest], _ctx), do: {s, rest}
  defp parse_primary([{:bool, b} | rest], _ctx), do: {b, rest}
  defp parse_primary([{:null, nil} | rest], _ctx), do: {nil, rest}
  defp parse_primary([{:undef, :undefined} | rest], _ctx), do: {:undefined, rest}
  defp parse_primary(_, _ctx), do: throw(:unexpected_token)

  defp parse_member(val, [:dot, {:ident, prop} | rest], ctx) do
    next = access_prop(val, prop)
    parse_member(next, rest, ctx)
  end

  defp parse_member(val, [:lbracket | rest], ctx) do
    {idx, rest2} = parse_or(rest, ctx)

    case rest2 do
      [:rbracket | rest3] ->
        next = access_prop(val, idx)
        parse_member(next, rest3, ctx)

      _ ->
        throw(:missing_rbracket)
    end
  end

  defp parse_member(_val, [:lparen | _], _ctx), do: throw(:no_function_calls)
  defp parse_member(val, rest, _ctx), do: {val, rest}

  defp access_prop(val, prop) when is_binary(prop) do
    cond do
      MapSet.member?(@blocked_props, prop) -> :undefined
      is_map(val) -> Map.get(val, prop, :undefined)
      prop == "length" and is_list(val) -> length(val)
      prop == "length" and is_binary(val) -> String.length(val)
      true -> :undefined
    end
  end

  defp access_prop(val, idx) when is_integer(idx) and is_list(val) do
    if idx >= 0 and idx < length(val), do: Enum.at(val, idx), else: :undefined
  end

  defp access_prop(val, idx) when is_map(val) do
    key = to_string(idx)
    if MapSet.member?(@blocked_props, key), do: :undefined, else: Map.get(val, key, :undefined)
  end

  defp access_prop(_, _), do: :undefined

  defp truthy?(v) when v in [false, nil, :undefined, 0, 0.0, ""], do: false
  defp truthy?(_), do: true

  defp strict_eq(a, b) when is_number(a) and is_number(b), do: a == b
  defp strict_eq(a, b), do: a === b

  defp loose_eq(a, b) when a in [nil, :undefined] and b in [nil, :undefined], do: true
  defp loose_eq(a, b) when is_number(a) and is_number(b), do: a == b
  defp loose_eq(a, b) when is_number(a) and is_binary(b), do: parse_num_eq(a, b)
  defp loose_eq(a, b) when is_binary(a) and is_number(b), do: parse_num_eq(b, a)
  defp loose_eq(a, b), do: a === b

  defp parse_num_eq(n, s) do
    case Float.parse(String.trim(s)) do
      {f, ""} -> n == f
      _ -> false
    end
  end

  defp compare_rel(op, a, b) when is_number(a) and is_number(b) do
    case op do
      ">" -> a > b
      ">=" -> a >= b
      "<" -> a < b
      "<=" -> a <= b
    end
  end

  defp compare_rel(op, a, b) when is_binary(a) and is_binary(b) do
    case op do
      ">" -> a > b
      ">=" -> a >= b
      "<" -> a < b
      "<=" -> a <= b
    end
  end

  defp compare_rel(_, _, _), do: false
end

defmodule Molecule.AiAgents.LLM do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-agents-llm`.

  Tool-calling agent loop over the bonded `@molecule/api-ai` provider.
  """
  @behaviour Molecule.AiAgents

  defmodule AgentRunError do
    defexception [:message, :usage, :steps, :cause]
  end

  def name, do: "llm"

  @impl true
  def run(opts, input) when is_map(input) do
    task = input["task"]
    messages = input["messages"]
    has_task = is_binary(task) and task != ""
    has_messages = is_list(messages) and messages != []

    cond do
      not has_task and not has_messages ->
        raise ArgumentError,
              "AgentRunInput requires a `task` string or a non-empty `messages` array."

      has_task and has_messages ->
        raise ArgumentError,
              "AgentRunInput accepts either `task` or `messages`, not both. Put the task in the `messages` history (as the last user message) or drop one of the two."

      true ->
        :ok
    end

    max_tool_chars =
      case input["maxToolResultChars"] do
        nil ->
          nil

        v when is_number(v) ->
          floored = floor(v)

          if floored < 1 do
            raise ArgumentError,
                  "`maxToolResultChars` must be a finite number of at least 1 character (received #{v}; fractional values are floored)."
          end

          floored

        v ->
          raise ArgumentError,
                "`maxToolResultChars` must be a finite number of at least 1 character (received #{inspect(v)}; fractional values are floored)."
      end

    max_steps = Map.get(input, "maxSteps", 10)

    if not is_number(max_steps) do
      raise ArgumentError, "maxSteps must be finite"
    end

    ai =
      case input["provider"] do
        nil ->
          opts[:ai] || Molecule.AI.provider!()

        provider_name ->
          Molecule.AI.by_name(provider_name) ||
            raise(ArgumentError, ~s(AI provider "#{provider_name}" is not bonded.))
      end

    init_messages =
      if has_messages do
        messages
      else
        [%{"role" => "user", "content" => task}]
      end

    init_usage = %{"inputTokens" => 0, "outputTokens" => 0}
    tools = input["tools"] || []
    tools_by_name = Map.new(tools, fn t -> {t["name"] || t[:name], t} end)

    state = %{
      ai: ai,
      input: input,
      tools: tools,
      tools_by_name: tools_by_name,
      max_tool_chars: max_tool_chars,
      max_steps: trunc(max_steps),
      messages: init_messages,
      steps: [],
      usage: init_usage,
      last_text: ""
    }

    loop(state, 0)
  end

  defp loop(%{max_steps: max_steps} = state, step_idx) when step_idx >= max_steps do
    if state.input["finalSynthesisOnBudgetExhaustion"] == true do
      final_synthesis(state)
    else
      output =
        if state.last_text != "",
          do: state.last_text,
          else: "Agent stopped: step budget exhausted before a final answer."

      %{"output" => output, "steps" => state.steps, "usage" => state.usage}
    end
  end

  defp loop(state, step_idx) do
    {turn, next_usage} = invoke_chat(state, state.messages, state.tools, state.usage)

    assistant_blocks =
      if(turn.text != "", do: [%{"type" => "text", "text" => turn.text}], else: []) ++
        Enum.map(turn.tool_uses, fn tu ->
          %{"type" => "tool_use", "id" => tu["id"], "name" => tu["name"], "input" => tu["input"]}
        end)

    assistant_msg =
      %{"role" => "assistant", "content" => assistant_blocks}
      |> then(&if(turn.reasoning != "", do: Map.put(&1, "reasoning", turn.reasoning), else: &1))

    next_messages = state.messages ++ [assistant_msg]

    if turn.tool_uses == [] do
      %{"output" => turn.text, "steps" => state.steps, "usage" => next_usage}
    else
      {tool_calls, result_blocks} =
        Enum.map_reduce(turn.tool_uses, [], fn tu, blocks_acc ->
          if aborted?(state.input["signal"]) do
            raise AgentRunError,
              message: "Agent run aborted before tool execution completed.",
              usage: next_usage,
              steps: state.steps
          end

          name = tu["name"]
          tu_id = tu["id"]
          tu_input = tu["input"] || %{}

          {raw_result, is_error} =
            case Map.get(state.tools_by_name, name) do
              nil ->
                {~s(Error: unknown tool "#{name}".), true}

              tool ->
                exec_fn = tool["execute"] || tool[:execute]

                try do
                  {exec_fn.(tu_input), false}
                rescue
                  e -> {"Error: #{Exception.message(e)}", true}
                end
            end

          model_content =
            raw_result
            |> stringify_result()
            |> maybe_truncate_tool_result(state.max_tool_chars)

          block =
            %{
              "type" => "tool_result",
              "tool_use_id" => tu_id,
              "content" => model_content
            }
            |> then(&if(is_error, do: Map.put(&1, "is_error", true), else: &1))

          call_rec = %{
            "id" => tu_id,
            "name" => name,
            "input" => tu_input,
            "result" => raw_result,
            "isError" => is_error
          }

          {call_rec, blocks_acc ++ [block]}
        end)

      step_rec =
        %{"toolCalls" => tool_calls}
        |> then(&if(turn.text != "", do: Map.put(&1, "text", turn.text), else: &1))

      next_state = %{
        state
        | messages: next_messages ++ [%{"role" => "user", "content" => result_blocks}],
          steps: state.steps ++ [step_rec],
          usage: next_usage,
          last_text: if(turn.text != "", do: turn.text, else: state.last_text)
      }

      loop(next_state, step_idx + 1)
    end
  end

  defp final_synthesis(state) do
    synth_msg = %{
      "role" => "user",
      "content" =>
        "The step budget is exhausted and no further tool calls are allowed. Do not request more tools. Answer now, using only the evidence already gathered in this conversation, and briefly state anything you had to leave unchecked."
    }

    {turn, next_usage} = invoke_chat(state, state.messages ++ [synth_msg], nil, state.usage)

    cond do
      turn.tool_uses != [] ->
        raise AgentRunError,
          message:
            "Agent step budget exhausted and the final synthesis turn requested another tool instead of answering; no further tool calls are allowed.",
          usage: next_usage,
          steps: state.steps

      String.trim(turn.text) == "" and turn.reasoning != "" ->
        raise AgentRunError,
          message:
            "Agent step budget exhausted and the final synthesis turn returned only reasoning text and no answer.",
          usage: next_usage,
          steps: state.steps

      String.trim(turn.text) == "" ->
        raise AgentRunError,
          message: "Agent step budget exhausted and the final synthesis turn produced no answer.",
          usage: next_usage,
          steps: state.steps

      true ->
        %{"output" => turn.text, "steps" => state.steps, "usage" => next_usage}
    end
  end

  defp invoke_chat(state, messages, tools, usage) do
    {mod, ref} = state.ai
    input = state.input
    on_event = input["onEvent"]

    params =
      %{
        messages: messages,
        stream: Map.get(input, "stream", true) != false
      }
      |> put_if("system", :system, input)
      |> put_if("model", :model, input)
      |> put_if("maxTokens", :maxTokens, input)
      |> put_if("temperature", :temperature, input)
      |> put_if("thinking", :thinking, input)
      |> put_if("cacheControl", :cacheControl, input)
      |> then(&if(is_list(tools) and tools != [], do: Map.put(&1, :tools, tools), else: &1))

    try do
      acc0 = %{
        text: [],
        reasoning: [],
        tool_uses: [],
        last_snapshot: nil,
        saw_done: false,
        usage: usage,
        error_message: nil
      }

      final =
        mod.chat(ref, params)
        |> Enum.reduce(acc0, fn event, acc ->
          if is_function(on_event, 1), do: on_event.(event)
          ev_type = event[:type] || event["type"]

          case ev_type do
            "text" ->
              %{acc | text: [event[:content] || event["content"] || "" | acc.text]}

            "thinking" ->
              %{acc | reasoning: [event[:content] || event["content"] || "" | acc.reasoning]}

            "tool_use" ->
              tu = %{
                "id" => event[:id] || event["id"],
                "name" => event[:name] || event["name"],
                "input" => event[:input] || event["input"] || %{}
              }

              %{acc | tool_uses: acc.tool_uses ++ [tu]}

            "usage" ->
              %{acc | last_snapshot: event[:usage] || event["usage"]}

            "done" ->
              u = event[:usage] || event["usage"]
              %{acc | saw_done: true, usage: add_usage(acc.usage, u)}

            "error" ->
              msg = event[:message] || event["message"] || "Unknown provider error"
              %{acc | error_message: acc.error_message || msg}

            _ ->
              acc
          end
        end)

      final_usage =
        if not final.saw_done and is_map(final.last_snapshot) do
          add_usage(final.usage, final.last_snapshot)
        else
          final.usage
        end

      if final.error_message != nil do
        raise AgentRunError,
          message: "AI provider error during agent run: #{final.error_message}",
          usage: final_usage,
          steps: state.steps
      end

      turn = %{
        text: final.text |> Enum.reverse() |> IO.iodata_to_binary(),
        reasoning: final.reasoning |> Enum.reverse() |> IO.iodata_to_binary(),
        tool_uses: final.tool_uses
      }

      {turn, final_usage}
    rescue
      e in AgentRunError ->
        reraise e, __STACKTRACE__

      e ->
        raise AgentRunError,
          message: Exception.message(e),
          usage: usage,
          steps: state.steps,
          cause: e
    end
  end

  defp put_if(map, src_key, dst_key, src) do
    case Map.get(src, src_key) do
      nil -> map
      val -> Map.put(map, dst_key, val)
    end
  end

  defp add_usage(acc, nil), do: acc

  defp add_usage(acc, delta) when is_map(delta) do
    in_tok = delta[:inputTokens] || delta["inputTokens"] || 0
    out_tok = delta[:outputTokens] || delta["outputTokens"] || 0
    cc_tok = delta[:cacheCreationInputTokens] || delta["cacheCreationInputTokens"]
    cr_tok = delta[:cacheReadInputTokens] || delta["cacheReadInputTokens"]

    acc
    |> Map.update!("inputTokens", &(&1 + in_tok))
    |> Map.update!("outputTokens", &(&1 + out_tok))
    |> then(fn m ->
      if is_number(cc_tok),
        do: Map.update(m, "cacheCreationInputTokens", cc_tok, &(&1 + cc_tok)),
        else: m
    end)
    |> then(fn m ->
      if is_number(cr_tok),
        do: Map.update(m, "cacheReadInputTokens", cr_tok, &(&1 + cr_tok)),
        else: m
    end)
  end

  defp aborted?(%{"aborted" => true}), do: true
  defp aborted?(%{aborted: true}), do: true
  defp aborted?(fun) when is_function(fun, 0), do: !!fun.()
  defp aborted?(_), do: false

  defp stringify_result(val) when is_binary(val), do: val

  defp stringify_result(val) do
    case Jason.encode(val) do
      {:ok, json} -> json
      _ -> inspect(val)
    end
  end

  defp maybe_truncate_tool_result(text, nil), do: text

  defp maybe_truncate_tool_result(text, max_chars) do
    total = String.length(text)

    if total <= max_chars do
      text
    else
      shown = String.slice(text, 0, max_chars)
      shown_len = String.length(shown)

      shown <>
        "\n\n[Truncated: #{shown_len} of #{total} characters shown. The complete result is retained outside this conversation; call the tool again with a narrower range or smaller scope to read the rest.]"
    end
  end
end

defmodule Molecule.AgentRuntime.Shared do
  @moduledoc false

  @github_url_regex ~r/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(\.git)?$/
  @github_token_regex ~r/^(ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}$/
  @hostname_regex ~r/^[a-z0-9.-]+$/i
  @egress_canary_host "example.com"
  @repo_dir "/workspace/repo"
  @prompt_path "/workspace/prompt.md"

  def repo_dir, do: @repo_dir
  def prompt_path, do: @prompt_path
  def egress_canary_host, do: @egress_canary_host

  def validate_preflight!(spec, opts, runtime_hosts) do
    repo_url = spec["repoUrl"] || ""

    if not Regex.match?(@github_url_regex, repo_url) do
      raise "repoUrl must be an https GitHub repo URL (https://github.com/owner/repo), got: #{repo_url}"
    end

    env = opts["env"] || %{}
    gh_token = env["GITHUB_TOKEN"]

    if is_binary(gh_token) and gh_token != "" and not Regex.match?(@github_token_regex, gh_token) do
      raise "GITHUB_TOKEN does not look like a GitHub token (expected ghp_/gho_/ghu_/ghs_/github_pat_ followed by at least 20 more characters) — refusing the run rather than placing a malformed credential into the sandbox."
    end

    allow_out = Enum.uniq(runtime_hosts ++ (spec["allowedHosts"] || []))

    Enum.each(allow_out, fn host ->
      if not is_binary(host) or not Regex.match?(@hostname_regex, host) or
           String.contains?(host, "..") do
        raise "allowedHosts entry #{inspect(host)} is not a bare hostname — refusing the run before it can reach the egress probe."
      end
    end)

    allow_out
  end

  def assert_egress!(handle, allow_out) do
    probe = fn host ->
      cmd =
        ~s|node -e "fetch('https://#{host}/').then(r => process.exit(0)).catch(() => process.exit(1))" --input-type=module 2>/dev/null|

      res = handle.exec.(cmd, timeout: 15_000)
      (res["exitCode"] || res[:exit_code] || 1) == 0
    end

    Enum.each(allow_out, fn host ->
      if not probe.(host) do
        raise "Egress pre-flight failed: #{host} is on the run's allowlist but was not reachable — refusing to inject credentials into a sandbox whose network is not what the run assumed."
      end
    end)

    if probe.(@egress_canary_host) do
      raise "Egress pre-flight failed: #{@egress_canary_host} is NOT on the run's allowlist but was reachable — egress is not deny-by-default. Refusing to inject credentials."
    end

    :ok
  end

  def clone_repo!(handle, repo_url, base_branch, gh_token, budget_ms) do
    askpass =
      if is_binary(gh_token) and gh_token != "" do
        hex = :crypto.strong_rand_bytes(16) |> Base.encode16(case: :lower)
        path = "/tmp/.mol-git-askpass-#{hex}"

        script =
          "#!/bin/sh\ncase \"$1\" in\n  Username*) echo 'x-access-token' ;;\n  *) printf '%s\\n' #{Molecule.AiTools.shell_quote(gh_token)} ;;\nesac\n"

        b64 = Base.encode64(script)

        handle.exec.(
          "printf '%s' #{Molecule.AiTools.shell_quote(b64)} | base64 -d > #{path} && chmod 700 #{path}",
          timeout: 15_000
        )

        path
      else
        nil
      end

    try do
      env_prefix =
        if askpass,
          do: "GIT_ASKPASS=#{Molecule.AiTools.shell_quote(askpass)} GIT_TERMINAL_PROMPT=0 ",
          else: "GIT_TERMINAL_PROMPT=0 "

      res =
        handle.exec.(
          "#{env_prefix}git clone --depth 1 #{Molecule.AiTools.shell_quote(repo_url)} #{@repo_dir}",
          timeout: min(180_000, budget_ms)
        )

      if (res["exitCode"] || 0) != 0 do
        raise "git clone failed: #{res["stderr"] || res["stdout"]}"
      end

      if is_binary(base_branch) and base_branch != "" do
        q = Molecule.AiTools.shell_quote(base_branch)

        res2 =
          handle.exec.(
            "cd #{@repo_dir} && #{env_prefix}git fetch --depth 1 origin #{q} && git checkout #{q}",
            timeout: 120_000
          )

        if (res2["exitCode"] || 0) != 0 do
          raise "git checkout #{base_branch} failed: #{res2["stderr"] || res2["stdout"]}"
        end
      end
    after
      if askpass, do: handle.exec.("rm -f #{askpass}", timeout: 10_000)
    end
  end

  def extract_patch(diff_output) when is_binary(diff_output) do
    case :binary.match(diff_output, "diff --git ") do
      {pos, _} ->
        body = binary_part(diff_output, pos, byte_size(diff_output) - pos)
        String.trim_trailing(body, "\n") <> "\n"

      :nomatch ->
        ""
    end
  end

  def redact_logs(text, env) when is_binary(text) do
    env
    |> Enum.reduce(text, fn {_k, v}, acc ->
      if is_binary(v) and String.length(v) >= 8 do
        String.replace(acc, v, "[REDACTED]")
      else
        acc
      end
    end)
    |> Molecule.AiTools.redact_secrets()
  end

  def classify_error_status(msg, aborted?) do
    cond do
      aborted? -> "cancelled"
      Regex.match?(~r/timed? ?out|timeout|ETIMEDOUT/i, msg) -> "timeout"
      true -> "failed"
    end
  end
end

defmodule Molecule.AgentRuntime.ClaudeCode do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-agent-runtime-claude-code`.
  """
  @behaviour Molecule.AgentRun
  alias Molecule.AgentRuntime.Shared

  @runtime_allowed_hosts [
    "api.anthropic.com",
    "github.com",
    "api.github.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    "registry.npmjs.org"
  ]

  @default_timeout_ms 600_000
  @default_cli_package "@anthropic-ai/claude-code@2.1.289"
  @default_model "claude-sonnet-5-5"
  @default_setup_slack_ms 240_000

  def name, do: "claude-code"
  def runtime_allowed_hosts, do: @runtime_allowed_hosts
  def default_cli_package, do: @default_cli_package
  def default_model, do: @default_model

  @impl true
  def run(config, spec, opts) do
    started = System.monotonic_time(:millisecond)
    env = opts["env"] || %{}
    timeout_ms = spec["timeoutMs"] || config[:timeout_ms] || @default_timeout_ms
    setup_slack = config[:setup_slack_ms] || @default_setup_slack_ms
    cli_pkg = config[:cli_package] || @default_cli_package
    model = spec["model"] || config[:default_model] || @default_model
    sandbox_provider = config[:sandbox_provider]

    {sandbox_id_ref, logs_ref} = {:erlang.make_ref(), []}
    Process.put({:cc_sandbox_id, sandbox_id_ref}, nil)
    Process.put({:cc_logs, sandbox_id_ref}, logs_ref)

    append_log = fn line ->
      cur = Process.get({:cc_logs, sandbox_id_ref}, [])
      Process.put({:cc_logs, sandbox_id_ref}, cur ++ [line])
    end

    try do
      allow_out = Shared.validate_preflight!(spec, opts, @runtime_allowed_hosts)
      id_suffix = Integer.to_string(:erlang.unique_integer([:positive]), 36)

      handle =
        sandbox_provider.create.(%{
          "projectId" => "agent-run-#{id_suffix}",
          "env" => %{},
          "labels" => %{"molecule.agent-run" => "1"}
        })

      Process.put({:cc_sandbox_id, sandbox_id_ref}, handle[:id] || handle["id"])

      if not is_function(handle[:apply_network], 1) do
        raise "sandbox provider cannot enforce per-run egress; refusing agent run"
      end

      handle.apply_network.(allow_out)
      Shared.assert_egress!(handle, allow_out)

      total_budget = timeout_ms + setup_slack

      Shared.clone_repo!(
        handle,
        spec["repoUrl"],
        spec["baseBranch"],
        env["GITHUB_TOKEN"],
        total_budget
      )

      install_res =
        handle.exec.("npm install -g #{Molecule.AiTools.shell_quote(cli_pkg)}",
          timeout: min(300_000, total_budget)
        )

      if (install_res["exitCode"] || 0) != 0 do
        raise "claude CLI install failed: #{install_res["stderr"] || install_res["stdout"]}"
      end

      handle.write_file.(Shared.prompt_path(), spec["prompt"] || "")

      agent_env =
        env
        |> Map.take([
          "ANTHROPIC_API_KEY",
          "GITHUB_TOKEN",
          "ANTHROPIC_BASE_URL",
          "ANTHROPIC_AUTH_TOKEN"
        ])
        |> Enum.reject(fn {_, v} -> is_nil(v) or v == "" end)
        |> Map.new()

      elapsed = System.monotonic_time(:millisecond) - started
      rem_ms = max(30_000, total_budget - elapsed)

      cmd =
        "cd #{Shared.repo_dir()} && cat #{Shared.prompt_path()} | claude -p --output-format json --model #{Molecule.AiTools.shell_quote(model)} --dangerously-skip-permissions"

      agent = handle.exec.(cmd, timeout: rem_ms, env: agent_env)
      stdout = agent["stdout"] || ""
      stderr = agent["stderr"] || ""
      append_log.(stdout)
      if stderr != "", do: append_log.(stderr)

      {cli_json, usage} = parse_cli_output(stdout)

      diff_res =
        handle.exec.(
          "cd #{Shared.repo_dir()} && git add -A && (git diff --cached --stat && git diff --cached)",
          timeout: 60_000
        )

      patch = Shared.extract_patch(diff_res["stdout"] || "")

      is_error =
        (is_map(cli_json) and cli_json["is_error"] == true) or (agent["exitCode"] || 0) != 0

      exit_status = if is_error, do: "failed", else: "completed"

      logs =
        Process.get({:cc_logs, sandbox_id_ref}, []) |> Enum.join("\n") |> Shared.redact_logs(env)

      %{
        "exitStatus" => exit_status,
        "patch" => patch,
        "logs" => logs,
        "computeMs" => System.monotonic_time(:millisecond) - started
      }
      |> then(&if(usage, do: Map.put(&1, "usage", usage), else: &1))
    rescue
      e ->
        msg = Exception.message(e)
        append_log.(msg)

        logs =
          Process.get({:cc_logs, sandbox_id_ref}, [])
          |> Enum.join("\n")
          |> Shared.redact_logs(env)

        aborted? = opts["signal"] == :aborted or get_in(opts, ["signal", "aborted"]) == true

        %{
          "exitStatus" => Shared.classify_error_status(msg, aborted?),
          "patch" => "",
          "logs" => logs,
          "computeMs" => System.monotonic_time(:millisecond) - started
        }
    after
      sid = Process.delete({:cc_sandbox_id, sandbox_id_ref})
      Process.delete({:cc_logs, sandbox_id_ref})

      if sid && is_map(sandbox_provider) && is_function(sandbox_provider[:destroy], 1) do
        try do
          sandbox_provider.destroy.(sid)
        rescue
          _ -> :ok
        end
      end
    end
  end

  defp parse_cli_output(stdout) do
    case :binary.match(stdout, "{") do
      {pos, _} ->
        slice = binary_part(stdout, pos, byte_size(stdout) - pos)

        case Jason.decode(slice) do
          {:ok, map} when is_map(map) -> {map, extract_usage(map)}
          _ -> {nil, nil}
        end

      :nomatch ->
        {nil, nil}
    end
  end

  defp extract_usage(map) do
    model_usage = map["modelUsage"]

    from_model =
      if is_map(model_usage) do
        Enum.find_value(Map.values(model_usage), fn u ->
          if is_map(u) and ((u["inputTokens"] || 0) > 0 or (u["outputTokens"] || 0) > 0) do
            %{
              "inputTokens" => u["inputTokens"] || 0,
              "outputTokens" => u["outputTokens"] || 0,
              "cacheReadTokens" => u["cacheReadInputTokens"] || 0,
              "cacheCreationTokens" => u["cacheCreationInputTokens"] || 0
            }
          end
        end)
      end

    from_model ||
      case map["usage"] do
        u when is_map(u) ->
          %{
            "inputTokens" => u["input_tokens"] || u["inputTokens"] || 0,
            "outputTokens" => u["output_tokens"] || u["outputTokens"] || 0,
            "cacheReadTokens" => u["cache_read_input_tokens"] || u["cacheReadInputTokens"] || 0,
            "cacheCreationTokens" =>
              u["cache_creation_input_tokens"] || u["cacheCreationInputTokens"] || 0
          }

        _ ->
          nil
      end
  end
end

defmodule Molecule.AgentRuntime.Pi do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-agent-runtime-pi`.
  """
  @behaviour Molecule.AgentRun
  alias Molecule.AgentRuntime.Shared

  @default_pi_cli_package "@earendil-works/pi-coding-agent@1.0.0"
  @default_timeout_ms 600_000
  @default_model "claude-sonnet-5-5"
  @default_setup_slack_ms 240_000

  @runtime_allowed_hosts [
    "github.com",
    "api.github.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    "registry.npmjs.org"
  ]

  @pi_providers %{
    "anthropic" => %{"keyEnv" => "ANTHROPIC_API_KEY", "host" => "api.anthropic.com"},
    "openai" => %{"keyEnv" => "OPENAI_API_KEY", "host" => "api.openai.com"},
    "google" => %{"keyEnv" => "GEMINI_API_KEY", "host" => "generativelanguage.googleapis.com"},
    "xai" => %{"keyEnv" => "XAI_API_KEY", "host" => "api.x.ai"},
    "deepseek" => %{"keyEnv" => "DEEPSEEK_API_KEY", "host" => "api.deepseek.com"},
    "moonshotai" => %{"keyEnv" => "MOONSHOT_API_KEY", "host" => "api.moonshot.ai"},
    "minimax" => %{"keyEnv" => "MINIMAX_API_KEY", "host" => "api.minimax.io"},
    "openrouter" => %{"keyEnv" => "OPENROUTER_API_KEY", "host" => "openrouter.ai"}
  }

  @default_model_map %{
    "claude-fable-5-2" => "anthropic/claude-fable-5-2",
    "claude-fable-5-1" => "anthropic/claude-fable-5-1",
    "claude-fable-5" => "anthropic/claude-fable-5",
    "claude-opus-5-5" => "anthropic/claude-opus-5-5",
    "claude-opus-5" => "anthropic/claude-opus-5",
    "claude-opus-4-8" => "anthropic/claude-opus-4-8",
    "claude-sonnet-5-5" => "anthropic/claude-sonnet-5-5",
    "claude-sonnet-5" => "anthropic/claude-sonnet-5",
    "claude-opus-4-7" => "anthropic/claude-opus-4-7",
    "claude-opus-4-6" => "anthropic/claude-opus-4-6",
    "claude-sonnet-4-6" => "anthropic/claude-sonnet-4-6",
    "claude-haiku-5-5" => "anthropic/claude-haiku-5-5",
    "claude-haiku-4-5-20251001" => "anthropic/claude-haiku-4-5-20251001",
    "claude-sonnet-5-6" => "anthropic/claude-sonnet-5-6",
    "claude-opus-5-6" => "anthropic/claude-opus-5-6",
    "gpt-6-astra" => "openai/gpt-6-astra",
    "gpt-6.1-sol" => "openai/gpt-6.1-sol",
    "gpt-6.1-terra" => "openai/gpt-6.1-terra",
    "gpt-6.3-astra" => "openai/gpt-6.3-astra",
    "gpt-6.3-astra-healthcare" => "openai/gpt-6.3-astra-healthcare",
    "gpt-6.2-sol" => "openai/gpt-6.2-sol",
    "gpt-6.2-astra" => "openai/gpt-6.2-astra",
    "gpt-6-sol" => "openai/gpt-6-sol",
    "gpt-6-luna" => "openai/gpt-6-luna",
    "gpt-5.6-sol" => "openai/gpt-5.6-sol",
    "gpt-5.6-terra" => "openai/gpt-5.6-terra",
    "gpt-5.6-luna" => "openai/gpt-5.6-luna",
    "gpt-5.5" => "openai/gpt-5.5",
    "gpt-5.4" => "openai/gpt-5.4",
    "gpt-5.4-mini" => "openai/gpt-5.4-mini",
    "gemini-helium" => "google/gemini-helium",
    "gemini-4-hydrogen" => "google/gemini-4-hydrogen",
    "gemini-4-carbon" => "google/gemini-4-carbon",
    "gemini-4-argon" => "google/gemini-4-argon",
    "gemini-4-neon" => "google/gemini-4-neon",
    "gemini-3.8-flash" => "google/gemini-3.8-flash",
    "gemini-3.7-flash" => "google/gemini-3.7-flash",
    "gemini-3.6-flash" => "google/gemini-3.6-flash",
    "gemini-3.5-flash" => "google/gemini-3.5-flash",
    "gemini-3.1-pro-preview" => "google/gemini-3.1-pro-preview",
    "grok-4.7" => "xai/grok-4.7",
    "grok-4.6" => "xai/grok-4.6",
    "grok-4.5" => "xai/grok-4.5",
    "grok-4.3" => "xai/grok-4.3",
    "deepseek-v4-pro" => "deepseek/deepseek-v4-pro",
    "deepseek-flash" => "deepseek/deepseek-flash",
    "deepseek-v4-flash" => "deepseek/deepseek-v4-flash",
    "deepseek-v4-flash-vision-exp" => "deepseek/deepseek-v4-flash-vision-exp",
    "kimi-k3" => "moonshotai/kimi-k3",
    "kimi-k3.1-pro-highspeed" => "moonshotai/kimi-k3.1-pro-highspeed",
    "kimi-k3.1-pro" => "moonshotai/kimi-k3.1-pro",
    "kimi-k3.2-flash" => "moonshotai/kimi-k3.2-flash",
    "kimi-k2.7-code" => "moonshotai/kimi-k2.7-code",
    "kimi-k2.6" => "moonshotai/kimi-k2.6",
    "minimax-m3" => "minimax/MiniMax-M3",
    "minimax-m3.1-flash" => "minimax/MiniMax-M3.1-Flash",
    "minimax-m4" => "minimax/MiniMax-M4",
    "minimax-m2.7" => "minimax/MiniMax-M2.7"
  }

  def name, do: "pi"
  def runtime_allowed_hosts, do: @runtime_allowed_hosts
  def default_pi_cli_package, do: @default_pi_cli_package
  def pi_providers, do: @pi_providers
  def default_model_map, do: @default_model_map

  def resolve_pi_model(id, model_map \\ @default_model_map, providers \\ @pi_providers) do
    qualified = Map.get(model_map, id, id)

    case String.split(qualified, "/", parts: 2) do
      [provider, model] when provider != "" and model != "" ->
        case Map.get(providers, provider) do
          nil ->
            raise ~s|Pi provider "#{provider}" (model "#{qualified}") is not configured: add it to the runtime's providers with its key env var and API host.|

          access ->
            %{
              "provider" => provider,
              "model" => model,
              "qualified" => qualified,
              "access" => access
            }
        end

      _ ->
        raise ~s|Model "#{id}" has no Pi mapping. Pass a fully qualified Pi id ("provider/id") or add it to the runtime's modelMap — a bare id would be fuzzy-matched by Pi and could select a different model.|
    end
  end

  def split_jsonl_records(text) when is_binary(text) do
    text
    |> String.split("\n")
    |> Enum.map(&String.trim_trailing(&1, "\r"))
    |> Enum.reject(&(String.trim(&1) == ""))
  end

  def summarize_pi_events(jsonl) when is_binary(jsonl) do
    jsonl |> split_jsonl_records() |> summarize_pi_records()
  end

  def summarize_pi_events(records) when is_list(records), do: summarize_pi_records(records)

  defp summarize_pi_records(records) do
    acc0 = %{
      saw_session_header: false,
      settled: false,
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      last_stop_reason: nil,
      last_error_message: nil,
      retry_failure: nil,
      texts: [],
      answered_by: []
    }

    final =
      records
      |> Enum.with_index()
      |> Enum.reduce(acc0, fn {line, idx}, acc ->
        case Jason.decode(line) do
          {:ok, ev} when is_map(ev) ->
            case ev["type"] do
              "session" ->
                if idx == 0, do: %{acc | saw_session_header: true}, else: acc

              "agent_settled" ->
                %{acc | settled: true}

              "message_end" ->
                msg = ev["message"] || %{}

                if msg["role"] == "assistant" do
                  u = msg["usage"] || %{}

                  text_blocks =
                    (msg["content"] || [])
                    |> Enum.flat_map(fn
                      %{"type" => "text", "text" => t} when is_binary(t) and t != "" -> [t]
                      _ -> []
                    end)

                  prov = msg["provider"]
                  mod = msg["model"]

                  answered =
                    if is_binary(prov) and is_binary(mod) do
                      id = "#{prov}/#{mod}"
                      if id in acc.answered_by, do: acc.answered_by, else: acc.answered_by ++ [id]
                    else
                      acc.answered_by
                    end

                  %{
                    acc
                    | input: acc.input + (u["input"] || 0),
                      output: acc.output + (u["output"] || 0),
                      cache_read: acc.cache_read + (u["cacheRead"] || 0),
                      cache_write: acc.cache_write + (u["cacheWrite"] || 0),
                      last_stop_reason: msg["stopReason"] || acc.last_stop_reason,
                      last_error_message: msg["errorMessage"] || acc.last_error_message,
                      texts: acc.texts ++ text_blocks,
                      answered_by: answered
                  }
                else
                  acc
                end

              "compaction_end" ->
                u = get_in(ev, ["result", "usage"]) || %{}

                %{
                  acc
                  | input: acc.input + (u["input"] || 0),
                    output: acc.output + (u["output"] || 0),
                    cache_read: acc.cache_read + (u["cacheRead"] || 0),
                    cache_write: acc.cache_write + (u["cacheWrite"] || 0)
                }

              "auto_retry_end" ->
                if ev["success"] == false do
                  %{acc | retry_failure: ev["errorMessage"] || "auto retry failed"}
                else
                  %{acc | retry_failure: nil}
                end

              _ ->
                acc
            end

          _ ->
            acc
        end
      end)

    %{
      "sawSessionHeader" => final.saw_session_header,
      "settled" => final.settled,
      "usage" => %{
        "inputTokens" => final.input,
        "outputTokens" => final.output,
        "cacheReadTokens" => final.cache_read,
        "cacheCreationTokens" => final.cache_write
      },
      "lastStopReason" => final.last_stop_reason,
      "lastErrorMessage" => final.last_error_message,
      "retryFailure" => final.retry_failure,
      "text" => Enum.join(final.texts, "\n\n"),
      "answeredBy" => final.answered_by
    }
  end

  defp strip_thinking(model) do
    Regex.replace(~r/:(off|minimal|low|medium|high|xhigh|max)$/, model, "")
  end

  @impl true
  def run(config, spec, opts) do
    started = System.monotonic_time(:millisecond)
    env = opts["env"] || %{}
    timeout_ms = spec["timeoutMs"] || config[:timeout_ms] || @default_timeout_ms
    setup_slack = config[:setup_slack_ms] || @default_setup_slack_ms
    cli_pkg = config[:cli_package] || @default_pi_cli_package
    model_id = spec["model"] || config[:default_model] || @default_model
    model_map = Map.merge(@default_model_map, config[:model_map] || %{})
    providers = Map.merge(@pi_providers, config[:providers] || %{})
    sandbox_provider = config[:sandbox_provider]

    ref = :erlang.make_ref()
    Process.put({:pi_sandbox_id, ref}, nil)
    Process.put({:pi_logs, ref}, [])

    append_log = fn line ->
      cur = Process.get({:pi_logs, ref}, [])
      Process.put({:pi_logs, ref}, cur ++ [line])
    end

    try do
      resolved = resolve_pi_model(model_id, model_map, providers)
      key_env = resolved["access"]["keyEnv"]
      model_key = env[key_env]

      if not is_binary(model_key) or model_key == "" do
        raise "#{key_env} is missing from opts.env — Pi needs it to call #{resolved["provider"]} (#{resolved["qualified"]})."
      end

      allow_out =
        Shared.validate_preflight!(
          spec,
          opts,
          [resolved["access"]["host"] | @runtime_allowed_hosts]
        )

      id_suffix = Integer.to_string(:erlang.unique_integer([:positive]), 36)

      handle =
        sandbox_provider.create.(%{
          "projectId" => "agent-run-#{id_suffix}",
          "env" => %{},
          "labels" => %{"molecule.agent-run" => "1"}
        })

      Process.put({:pi_sandbox_id, ref}, handle[:id] || handle["id"])

      if not is_function(handle[:apply_network], 1) do
        raise "sandbox provider cannot enforce per-run egress; refusing agent run"
      end

      handle.apply_network.(allow_out)
      Shared.assert_egress!(handle, allow_out)

      node_check =
        handle.exec.(
          ~s{node -e "const [M,m]=process.versions.node.split('.').map(Number); process.exit(M>22||(M===22&&m>=19)?0:1)"},
          timeout: 10_000
        )

      if (node_check["exitCode"] || 1) != 0 do
        raise "pi CLI needs Node.js >= 22.19 in the sandbox image."
      end

      total_budget = timeout_ms + setup_slack

      Shared.clone_repo!(
        handle,
        spec["repoUrl"],
        spec["baseBranch"],
        env["GITHUB_TOKEN"],
        total_budget
      )

      install_res =
        handle.exec.(
          "npm install -g --ignore-scripts #{Molecule.AiTools.shell_quote(cli_pkg)}",
          timeout: min(300_000, total_budget)
        )

      if (install_res["exitCode"] || 0) != 0 do
        raise "pi CLI install failed: #{install_res["stderr"] || install_res["stdout"]}"
      end

      handle.write_file.(Shared.prompt_path(), spec["prompt"] || "")

      approve_flag =
        if config[:approve_project_files] == true, do: "--approve", else: "--no-approve"

      tools_flag =
        if is_list(config[:tools]) and config[:tools] != [] do
          " --tools " <> Molecule.AiTools.shell_quote(Enum.join(config[:tools], ","))
        else
          ""
        end

      agent_env = %{
        "PI_OFFLINE" => "1",
        "PI_SKIP_VERSION_CHECK" => "1",
        "PI_TELEMETRY" => "0",
        key_env => model_key
      }

      elapsed = System.monotonic_time(:millisecond) - started
      rem_ms = max(30_000, total_budget - elapsed)

      cmd =
        "cd #{Shared.repo_dir()} && cat #{Shared.prompt_path()} | pi --mode json --no-session --offline #{approve_flag} --model #{Molecule.AiTools.shell_quote(resolved["qualified"])}#{tools_flag}"

      agent = handle.exec.(cmd, timeout: rem_ms, env: agent_env)
      stdout = agent["stdout"] || ""
      stderr = agent["stderr"] || ""
      append_log.(stdout)
      if stderr != "", do: append_log.(stderr)

      summary = summarize_pi_events(stdout)
      expected_answer = "#{resolved["provider"]}/#{strip_thinking(resolved["model"])}"
      wrong_model? = Enum.any?(summary["answeredBy"], &(&1 != expected_answer))
      now_elapsed = System.monotonic_time(:millisecond) - started

      exit_status =
        cond do
          not summary["settled"] ->
            if now_elapsed >= total_budget - 1_000, do: "timeout", else: "failed"

          summary["lastStopReason"] == "aborted" ->
            "cancelled"

          summary["lastStopReason"] in ["error", nil] or summary["retryFailure"] != nil or
            (agent["exitCode"] || 0) != 0 or wrong_model? ->
            "failed"

          true ->
            "completed"
        end

      diff_res =
        handle.exec.(
          "cd #{Shared.repo_dir()} && git add -A && (git diff --cached --stat && git diff --cached)",
          timeout: 60_000
        )

      patch = Shared.extract_patch(diff_res["stdout"] || "")
      logs = Process.get({:pi_logs, ref}, []) |> Enum.join("\n") |> Shared.redact_logs(env)

      %{
        "exitStatus" => exit_status,
        "patch" => patch,
        "logs" => logs,
        "usage" => summary["usage"],
        "computeMs" => System.monotonic_time(:millisecond) - started
      }
    rescue
      e ->
        msg = Exception.message(e)
        append_log.(msg)
        logs = Process.get({:pi_logs, ref}, []) |> Enum.join("\n") |> Shared.redact_logs(env)
        aborted? = opts["signal"] == :aborted or get_in(opts, ["signal", "aborted"]) == true

        %{
          "exitStatus" => Shared.classify_error_status(msg, aborted?),
          "patch" => "",
          "logs" => logs,
          "computeMs" => System.monotonic_time(:millisecond) - started
        }
    after
      sid = Process.delete({:pi_sandbox_id, ref})
      Process.delete({:pi_logs, ref})

      if sid && is_map(sandbox_provider) && is_function(sandbox_provider[:destroy], 1) do
        try do
          sandbox_provider.destroy.(sid)
        rescue
          _ -> :ok
        end
      end
    end
  end
end
