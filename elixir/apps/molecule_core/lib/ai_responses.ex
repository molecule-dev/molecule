defmodule Molecule.AI.Responses do
  @moduledoc """
  Shared OpenAI-family Responses API (`/v1/responses`) client supporting OpenAI,
  MiniMax, Alibaba, Moonshot, and xAI dialects, streaming SSE, tool replay signatures,
  reasoning deltas, search metering, and cross-talk identity checks.
  """
  alias Molecule.AI
  alias Molecule.AI.Transport

  def chat(opts, params, dialect_cfg) do
    AI.events(fn ->
      req_id = Transport.request_id(params)
      base_url = Transport.strip_trailing_slash(dialect_cfg[:base_url])
      url = base_url <> "/v1/responses"
      endpoint = "/v1/responses"
      model = dialect_cfg[:model]
      stream? = Transport.get(params, :stream, true) != false
      replay_prefix = dialect_cfg[:replay_prefix]
      system_mode = dialect_cfg[:system_mode] || :instructions
      include_reasoning = Keyword.get(dialect_cfg, :include_reasoning, false)
      user_field = dialect_cfg[:user_field] || :safety_identifier
      allow_temperature = Keyword.get(dialect_cfg, :allow_temperature, true)
      allow_tool_choice = Keyword.get(dialect_cfg, :allow_tool_choice, true)
      effort_filter = dialect_cfg[:effort_filter]
      extra_body = Transport.get(params, :extraBody) || %{}

      {input_items, instructions} = build_input(params, model, replay_prefix, system_mode)

      body =
        extra_body
        |> Map.merge(%{
          "model" => model,
          "input" => input_items,
          "max_output_tokens" => Transport.get(params, :maxTokens) || 4096,
          "store" => false,
          "stream" => stream?
        })
        |> then(fn b ->
          if include_reasoning,
            do: Map.put(b, "include", ["reasoning.encrypted_content"]),
            else: b
        end)
        |> then(fn b ->
          if is_binary(instructions) and instructions != "",
            do: Map.put(b, "instructions", instructions),
            else: b
        end)
        |> maybe_put_end_user(user_field, Transport.get(params, :endUserId))
        |> then(fn b ->
          if dialect_cfg[:mol_request_id_metadata] do
            meta = Map.merge(b["metadata"] || %{}, %{"mol_request_id" => req_id})
            Map.put(b, "metadata", meta)
          else
            b
          end
        end)
        |> then(fn b ->
          temp = Transport.get(params, :temperature)

          if allow_temperature and is_number(temp) and Transport.get(params, :thinking) == nil do
            Map.put(b, "temperature", temp)
          else
            b
          end
        end)
        |> maybe_put_reasoning(Transport.get(params, :thinking), effort_filter)
        |> maybe_put_tools(Transport.get(params, :tools), Transport.get(params, :serverTools))
        |> then(fn b ->
          if allow_tool_choice,
            do: maybe_put_tool_choice(b, Transport.get(params, :toolChoice)),
            else: b
        end)

      headers =
        [{"x-mol-request-id", req_id} | dialect_cfg[:headers] || []]

      case Transport.post_with_retries(opts, params, %{
             url: url,
             headers: headers,
             body: body,
             provider: dialect_cfg[:provider],
             model: model,
             timeout: dialect_cfg[:timeout],
             retry_statuses: dialect_cfg[:retry_statuses] || [429, 503],
             non_retryable?: dialect_cfg[:non_retryable?]
           }) do
        {:ok, _status, resp_headers, raw_body} ->
          trace_id = Transport.extract_trace_id(resp_headers, dialect_cfg[:trace_headers] || [])

          if Transport.sse_response?(resp_headers, raw_body) do
            parse_sse_stream(raw_body, params, req_id, trace_id, model, endpoint, replay_prefix)
          else
            parse_json_response(
              raw_body,
              params,
              req_id,
              trace_id,
              model,
              endpoint,
              replay_prefix
            )
          end

        {:http_error, status, _headers, upstream, non_retry} ->
          {:error,
           Transport.classify_http_error(status, upstream, non_retry,
             context_regex: dialect_cfg[:context_regex],
             custom_classifier: dialect_cfg[:custom_classifier]
           )}

        {:transport_error, ev} ->
          {:error, ev}
      end
    end)
  end

  defp maybe_put_end_user(body, _field, nil), do: body
  defp maybe_put_end_user(body, _field, ""), do: body

  defp maybe_put_end_user(body, :safety_identifier, uid),
    do: Map.put(body, "safety_identifier", uid)

  defp maybe_put_end_user(body, :user, uid), do: Map.put(body, "user", uid)
  defp maybe_put_end_user(body, _, _), do: body

  defp maybe_put_reasoning(body, nil, _filter), do: body

  defp maybe_put_reasoning(body, thinking, filter) when is_map(thinking) do
    effort = Transport.get(thinking, :effort)

    cond do
      is_binary(effort) and (filter == nil or effort in filter) ->
        Map.put(body, "reasoning", %{"effort" => effort})

      true ->
        body
    end
  end

  defp maybe_put_tools(body, tools, server_tools) do
    fn_tools =
      Enum.map(tools || [], fn t ->
        %{
          "type" => "function",
          "name" => Transport.get(t, :name),
          "description" => Transport.get(t, :description) || "",
          "parameters" =>
            Transport.get(t, :parameters) || %{"type" => "object", "properties" => %{}},
          "strict" => false
        }
      end)

    srv_tools =
      Enum.map(server_tools || [], fn st ->
        st
        |> Map.new(fn {k, v} -> {to_string(k), v} end)
        |> Map.delete("name")
      end)

    all = fn_tools ++ srv_tools
    if all == [], do: body, else: Map.put(body, "tools", all)
  end

  defp maybe_put_tool_choice(body, nil), do: body
  defp maybe_put_tool_choice(body, "auto"), do: Map.put(body, "tool_choice", "auto")
  defp maybe_put_tool_choice(body, "required"), do: Map.put(body, "tool_choice", "required")

  defp maybe_put_tool_choice(body, tc) when is_map(tc) do
    case to_string(Transport.get(tc, :type)) do
      "tool" ->
        Map.put(body, "tool_choice", %{"type" => "function", "name" => Transport.get(tc, :name)})

      "required" ->
        Map.put(body, "tool_choice", "required")

      "auto" ->
        Map.put(body, "tool_choice", "auto")

      _ ->
        body
    end
  end

  defp maybe_put_tool_choice(body, _), do: body

  defp build_input(params, model, replay_prefix, system_mode) do
    system = Transport.get(params, :system)

    {prefix_items, instructions} =
      cond do
        not is_binary(system) or system == "" ->
          {[], nil}

        system_mode == :developer_input ->
          {[%{"role" => "developer", "content" => system}], nil}

        true ->
          {[], system}
      end

    msg_items =
      Enum.flat_map(Transport.get(params, :messages) || [], fn msg ->
        role = to_string(Transport.get(msg, :role))
        content = Transport.get(msg, :content)

        cond do
          is_binary(content) ->
            [%{"role" => role, "content" => content}]

          is_list(content) ->
            format_responses_blocks(role, content, model, replay_prefix)

          true ->
            []
        end
      end)

    {prefix_items ++ msg_items, instructions}
  end

  defp format_responses_blocks(role, blocks, model, replay_prefix) do
    Enum.flat_map(blocks, fn block ->
      case to_string(Transport.get(block, :type)) do
        "text" ->
          type = if role == "assistant", do: "output_text", else: "input_text"

          [
            %{
              "role" => role,
              "content" => [%{"type" => type, "text" => Transport.get(block, :text) || ""}]
            }
          ]

        "image" ->
          mt = Transport.get(block, :mediaType) || "image/png"
          data = Transport.get(block, :data) || ""

          [
            %{
              "role" => role,
              "content" => [
                %{"type" => "input_image", "image_url" => "data:#{mt};base64,#{data}"}
              ]
            }
          ]

        "tool_use" ->
          replayed = decode_replay_items(Transport.get(block, :signature), replay_prefix, model)
          input = Transport.get(block, :input) || %{}
          args = if is_binary(input), do: input, else: Jason.encode!(input)

          call_item = %{
            "type" => "function_call",
            "call_id" => Transport.get(block, :id),
            "name" => Transport.get(block, :name),
            "arguments" => args
          }

          replayed ++ [call_item]

        "tool_result" ->
          raw = Transport.get(block, :content)
          output = if is_binary(raw), do: raw, else: Jason.encode!(raw)

          [
            %{
              "type" => "function_call_output",
              "call_id" => Transport.get(block, :tool_use_id),
              "output" => output
            }
          ]

        other when other in ["document", "audio", "video"] ->
          label = String.capitalize(other)
          mt = Transport.get(block, :mediaType) || "application/octet-stream"

          [
            %{
              "role" => role,
              "content" => [
                %{
                  "type" => "input_text",
                  "text" => "[#{label} attachment (#{mt}) — not supported by this provider]"
                }
              ]
            }
          ]

        _ ->
          []
      end
    end)
  end

  defp decode_replay_items(sig, prefix, current_model)
       when is_binary(sig) and is_binary(prefix) do
    if String.starts_with?(sig, prefix) do
      json = String.slice(sig, byte_size(prefix)..-1//1)

      case Jason.decode(json) do
        {:ok, %{"model" => sig_model, "items" => items}} when is_list(items) ->
          Enum.filter(items, fn item ->
            case item["type"] do
              "reasoning" -> sig_model == current_model
              _ -> true
            end
          end)

        _ ->
          []
      end
    else
      []
    end
  end

  defp decode_replay_items(_, _, _), do: []

  defp encode_replay_signature(_prefix, _model, []), do: nil
  defp encode_replay_signature(nil, _model, _items), do: nil

  defp encode_replay_signature(prefix, model, items) do
    prefix <> Jason.encode!(%{"model" => model, "items" => items})
  end

  # --- SSE Parsing ---

  defp parse_sse_stream(raw_body, params, req_id, trace_id, model, endpoint, replay_prefix) do
    frames = Transport.parse_sse_frames(raw_body)

    init = %{
      events: [],
      resp_id: nil,
      resp_model: model,
      calls: %{},
      replay_items: [],
      web_searches: 0,
      completed_usage: nil,
      failed: false
    }

    state =
      Enum.reduce_while(frames, init, fn frame, acc ->
        case frame do
          :empty ->
            {:cont, acc}

          :keep_alive ->
            {:cont, %{acc | events: [%{type: "keep_alive"} | acc.events]}}

          {:frame, _ev, "[DONE]"} ->
            {:halt, acc}

          {:frame, ev_name, data} ->
            case Jason.decode(data) do
              {:ok, payload} when is_map(payload) ->
                if Transport.check_identity(payload, params, req_id) == :foreign_reply do
                  {:halt,
                   %{acc | events: [Transport.api_error_event() | acc.events], failed: true}}
                else
                  handle_sse_payload(ev_name || payload["type"], payload, acc, replay_prefix)
                end

              _ ->
                {:cont, acc}
            end
        end
      end)

    if state.failed do
      {:ok, Enum.reverse(state.events)}
    else
      case state.completed_usage do
        nil ->
          {:ok, Enum.reverse([Transport.api_error_event() | state.events])}

        usage ->
          meta =
            Transport.build_provider_meta(
              req_id,
              state.resp_id,
              trace_id,
              state.resp_model,
              endpoint
            )

          done_ev = AI.done(usage, meta)
          {:ok, Enum.reverse([done_ev | state.events])}
      end
    end
  end

  defp handle_sse_payload("response.created", payload, acc, _rp) do
    resp = payload["response"] || %{}

    {:cont,
     %{
       acc
       | resp_id: resp["id"] || acc.resp_id,
         resp_model: resp["model"] || acc.resp_model
     }}
  end

  defp handle_sse_payload("response.output_text.delta", %{"delta" => delta}, acc, _rp)
       when is_binary(delta) and delta != "" do
    {:cont, %{acc | events: [%{type: "text", content: delta} | acc.events]}}
  end

  defp handle_sse_payload(ev, %{"delta" => delta}, acc, _rp)
       when ev in ["response.reasoning_text.delta", "response.reasoning_summary_text.delta"] and
              is_binary(delta) and delta != "" do
    {:cont, %{acc | events: [%{type: "thinking", content: delta} | acc.events]}}
  end

  defp handle_sse_payload("response.output_item.added", %{"item" => item}, acc, _rp)
       when is_map(item) do
    case item["type"] do
      "web_search_call" ->
        searches = acc.web_searches + 1

        usage_ev = %{
          type: "usage",
          usage: %{inputTokens: 0, outputTokens: 0, webSearchRequests: searches}
        }

        {:cont, %{acc | web_searches: searches, events: [usage_ev | acc.events]}}

      "function_call" ->
        item_id = item["id"] || item["call_id"]
        call_id = item["call_id"] || item_id
        name = item["name"] || ""
        calls = Map.put(acc.calls, item_id, %{call_id: call_id, name: name, args: ""})
        ev = %{type: "tool_use_start", id: call_id, name: name}
        {:cont, %{acc | calls: calls, events: [ev | acc.events]}}

      _ ->
        {:cont, acc}
    end
  end

  defp handle_sse_payload("response.function_call_arguments.delta", payload, acc, _rp) do
    item_id = payload["item_id"]
    delta = payload["delta"] || ""

    case Map.get(acc.calls, item_id) do
      nil ->
        {:cont, acc}

      call ->
        updated = %{call | args: call.args <> delta}
        calls = Map.put(acc.calls, item_id, updated)

        ev = %{
          type: "tool_input_delta",
          id: call.call_id,
          chars: String.length(delta),
          text: delta
        }

        {:cont, %{acc | calls: calls, events: [ev | acc.events]}}
    end
  end

  defp handle_sse_payload("response.output_item.done", %{"item" => item}, acc, replay_prefix)
       when is_map(item) do
    case item["type"] do
      "function_call" ->
        item_id = item["id"] || item["call_id"]
        tracked = Map.get(acc.calls, item_id, %{})
        call_id = item["call_id"] || tracked[:call_id] || item_id
        name = item["name"] || tracked[:name] || ""
        raw_args = item["arguments"] || tracked[:args] || "{}"

        input =
          case Jason.decode(raw_args) do
            {:ok, map} when is_map(map) -> map
            _ -> %{}
          end

        sig =
          encode_replay_signature(replay_prefix, acc.resp_model, Enum.reverse(acc.replay_items))

        ev =
          %{type: "tool_use", id: call_id, name: name, input: input}
          |> Transport.maybe_put(:signature, sig)

        {:cont, %{acc | replay_items: [], events: [ev | acc.events]}}

      type when type in ["reasoning", "web_search_call"] ->
        {:cont, %{acc | replay_items: [item | acc.replay_items]}}

      _ ->
        {:cont, acc}
    end
  end

  defp handle_sse_payload(ev, payload, acc, _rp)
       when ev in ["response.completed", "response.incomplete"] do
    resp = payload["response"] || payload
    usage = extract_responses_usage(resp, acc.web_searches)

    {:cont,
     %{
       acc
       | resp_id: resp["id"] || acc.resp_id,
         resp_model: resp["model"] || acc.resp_model,
         completed_usage: usage
     }}
  end

  defp handle_sse_payload(ev, payload, acc, _rp) when ev in ["response.failed", "error"] do
    err = get_in(payload, ["response", "error"]) || payload["error"] || payload
    {:halt, %{acc | events: [Transport.classify_stream_error(err) | acc.events], failed: true}}
  end

  defp handle_sse_payload(_other, _payload, acc, _rp) do
    {:cont, %{acc | events: [%{type: "keep_alive"} | acc.events]}}
  end

  # --- Non-Streaming JSON Parsing ---

  defp parse_json_response(raw_body, params, req_id, trace_id, model, endpoint, replay_prefix) do
    with {:ok, payload} <- decode_json(raw_body),
         true <- is_map(payload) do
      if Transport.check_identity(payload, params, req_id) == :foreign_reply do
        {:ok, [Transport.api_error_event()]}
      else
        if payload["error"] != nil do
          {:ok, [Transport.classify_stream_error(payload["error"])]}
        else
          resp_id = payload["id"]
          resp_model = payload["model"] || model

          {events_rev, _replay, searches} =
            Enum.reduce(payload["output"] || [], {[], [], 0}, fn item, {evs, replay, ws} ->
              case item["type"] do
                "message" ->
                  text_evs =
                    for part <- item["content"] || [],
                        part["type"] in ["output_text", "text"] and is_binary(part["text"]) do
                      %{type: "text", content: part["text"]}
                    end

                  {Enum.reverse(text_evs) ++ evs, replay, ws}

                "reasoning" ->
                  think_text =
                    (item["summary"] || item["content"] || [])
                    |> Enum.map_join("", fn p ->
                      p["text"] || p["summary_text"] || p["reasoning_text"] || ""
                    end)

                  evs =
                    if think_text != "",
                      do: [%{type: "thinking", content: think_text} | evs],
                      else: evs

                  {evs, [item | replay], ws}

                "web_search_call" ->
                  {evs, [item | replay], ws + 1}

                "function_call" ->
                  call_id = item["call_id"] || item["id"]
                  name = item["name"] || ""

                  input =
                    case Jason.decode(item["arguments"] || "{}") do
                      {:ok, map} when is_map(map) -> map
                      _ -> %{}
                    end

                  sig = encode_replay_signature(replay_prefix, resp_model, Enum.reverse(replay))

                  ev =
                    %{type: "tool_use", id: call_id, name: name, input: input}
                    |> Transport.maybe_put(:signature, sig)

                  {[ev | evs], [], ws}

                _ ->
                  {evs, replay, ws}
              end
            end)

          usage = extract_responses_usage(payload, searches)
          meta = Transport.build_provider_meta(req_id, resp_id, trace_id, resp_model, endpoint)
          {:ok, Enum.reverse([AI.done(usage, meta) | events_rev])}
        end
      end
    else
      _ -> {:ok, [Transport.api_error_event()]}
    end
  end

  defp extract_responses_usage(resp, counted_searches) do
    u = resp["usage"] || %{}
    base = Transport.normalize_openai_usage(u)

    searches =
      get_in(resp, ["tool_usage", "web_search", "num_requests"]) ||
        get_in(u, ["x_tools", "web_search", "count"]) ||
        get_in(u, ["server_side_tool_usage_details", "web_search_calls"]) ||
        counted_searches

    if is_integer(searches) and searches > 0 do
      Map.put(base, :webSearchRequests, searches)
    else
      base
    end
  end

  defp decode_json(body) when is_map(body), do: {:ok, body}
  defp decode_json(body) when is_binary(body), do: Jason.decode(body)
  defp decode_json(_), do: {:error, :invalid}
end
