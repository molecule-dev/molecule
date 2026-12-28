defmodule Molecule.AI.Anthropic do
  @moduledoc "Anthropic Messages API provider with streaming SSE, adaptive/budget thinking, caching, multimodal blocks, and retries."
  @behaviour Molecule.AI
  alias Molecule.AI
  alias Molecule.AI.Transport

  @default_base_url "https://api.anthropic.com"
  # The TypeScript bond's default (@molecule/api-ai-anthropic): the current Opus
  # in the ai-models catalog. The two literals move in the same change.
  @default_model "claude-opus-5-6"

  @doc "Sanitizes arbitrary tool call IDs to Anthropic's `[a-zA-Z0-9_-]+` grammar using FNV-1a 32-bit suffix."
  def to_anthropic_tool_id(id) when is_binary(id) do
    if Regex.match?(~r/\A[a-zA-Z0-9_-]+\z/, id) do
      id
    else
      sanitized = Regex.replace(~r/[^a-zA-Z0-9_-]/, id, "_")

      hash =
        fnv1a_32(id) |> Integer.to_string(16) |> String.downcase() |> String.pad_leading(8, "0")

      sanitized <> "_" <> hash
    end
  end

  defp fnv1a_32(bin) do
    for <<byte <- bin>>, reduce: 0x811C9DC5 do
      acc ->
        Bitwise.band(Bitwise.bxor(acc, byte) * 0x01000193, 0xFFFFFFFF)
    end
  end

  @impl true
  def chat(opts, params) do
    AI.events(fn ->
      base_url =
        Transport.strip_trailing_slash(
          opts[:base_url] || System.get_env("ANTHROPIC_BASE_URL") || @default_base_url
        )

      is_default = base_url == @default_base_url
      token = opts[:token] || opts[:api_key] || System.get_env("ANTHROPIC_API_KEY")

      if is_default and token in [nil, ""] do
        {:error, :missing_key}
      else
        req_id = Transport.request_id(params)
        {_canonical, model} = Transport.resolve_model(opts, params, @default_model)
        stream? = Transport.get(params, :stream, true) != false
        thinking = Transport.get(params, :thinking)
        speed = Transport.get(params, :speed)
        cache_ctrl = Transport.get(params, :cacheControl)
        extra_body = Transport.get(params, :extraBody) || %{}

        {system_text, messages} = format_messages(params)

        betas =
          []
          |> then(fn b ->
            if is_map(thinking) and is_nil(Transport.get(thinking, :effort)),
              do: ["interleaved-thinking-2025-05-14" | b],
              else: b
          end)
          |> then(fn b ->
            if speed == "fast", do: ["fast-mode-2026-02-01" | b], else: b
          end)
          |> Enum.reverse()

        headers =
          [{"anthropic-version", "2023-06-01"}, {"x-mol-request-id", req_id}]
          |> then(fn h -> if token not in [nil, ""], do: [{"x-api-key", token} | h], else: h end)
          |> then(fn h ->
            if betas != [], do: [{"anthropic-beta", Enum.join(betas, ",")} | h], else: h
          end)

        body =
          extra_body
          |> Map.merge(%{
            "model" => model,
            "max_tokens" => Transport.get(params, :maxTokens) || 4096,
            "messages" => messages,
            "stream" => stream?
          })
          |> maybe_put_system(system_text, cache_ctrl)
          |> then(fn b ->
            if cache_ctrl != nil,
              do: Map.put(b, "cache_control", %{"type" => "ephemeral"}),
              else: b
          end)
          |> maybe_put_thinking_and_temp(thinking, Transport.get(params, :temperature))
          |> maybe_put_tools(
            Transport.get(params, :tools),
            Transport.get(params, :serverTools),
            cache_ctrl
          )
          |> maybe_put_tool_choice(Transport.get(params, :toolChoice))
          |> then(fn b ->
            uid = Transport.get(params, :endUserId)

            if is_binary(uid) and uid != "",
              do: Map.put(b, "metadata", %{"user_id" => uid}),
              else: b
          end)
          |> then(fn b -> if speed == "fast", do: Map.put(b, "speed", "fast"), else: b end)
          |> then(fn b ->
            stop = Transport.get(params, :stop)
            if is_list(stop) and stop != [], do: Map.put(b, "stop_sequences", stop), else: b
          end)

        case Transport.post_with_retries(opts, params, %{
               url: base_url <> "/v1/messages",
               headers: headers,
               body: body,
               provider: "anthropic",
               model: model,
               retry_statuses: [429, 529, 503]
             }) do
          {:ok, _status, resp_headers, raw_body} ->
            trace_id = Transport.extract_trace_id(resp_headers)

            if Transport.sse_response?(resp_headers, raw_body) do
              parse_sse(raw_body, params, req_id, trace_id, model)
            else
              parse_json(raw_body, params, req_id, trace_id, model)
            end

          {:http_error, status, _headers, upstream, non_retry} ->
            {:error,
             Transport.classify_http_error(status, upstream, non_retry,
               custom_classifier: fn
                 400, %{message: msg}, _ when is_binary(msg) ->
                   if Regex.match?(~r/credit balance|billing/i, msg) do
                     Transport.error_event(
                       "AI provider credit balance is too low.",
                       "ai.error.creditBalanceLow"
                     )
                   end

                 _, _, _ ->
                   nil
               end
             )}

          {:transport_error, ev} ->
            {:error, ev}
        end
      end
    end)
  end

  defp format_messages(params) do
    raw_msgs = Transport.get(params, :messages) || []
    top_sys = Transport.get(params, :system)

    {inline_sys, non_sys} =
      Enum.split_with(raw_msgs, &(to_string(Transport.get(&1, :role)) == "system"))

    sys_parts =
      ([top_sys] ++ Enum.map(inline_sys, &extract_text_content(Transport.get(&1, :content))))
      |> Enum.filter(&(is_binary(&1) and &1 != ""))

    system_text = if sys_parts == [], do: nil, else: Enum.join(sys_parts, "\n\n")

    formatted =
      Enum.map(non_sys, fn m ->
        role = to_string(Transport.get(m, :role))
        content = Transport.get(m, :content)

        formatted_content =
          cond do
            is_binary(content) -> content
            is_list(content) -> Enum.map(content, &format_block/1) |> Enum.reject(&is_nil/1)
            true -> ""
          end

        %{"role" => role, "content" => formatted_content}
      end)

    {system_text, formatted}
  end

  defp extract_text_content(c) when is_binary(c), do: c

  defp extract_text_content(blocks) when is_list(blocks) do
    Enum.map_join(blocks, "\n", fn b -> Transport.get(b, :text) || "" end)
  end

  defp extract_text_content(_), do: ""

  defp format_block(b) do
    case to_string(Transport.get(b, :type)) do
      "text" ->
        %{"type" => "text", "text" => Transport.get(b, :text) || ""}

      "image" ->
        %{
          "type" => "image",
          "source" => %{
            "type" => "base64",
            "media_type" => Transport.get(b, :mediaType) || "image/png",
            "data" => Transport.get(b, :data) || ""
          }
        }

      "document" ->
        %{
          "type" => "document",
          "source" => %{
            "type" => "base64",
            "media_type" => Transport.get(b, :mediaType) || "application/pdf",
            "data" => Transport.get(b, :data) || ""
          }
        }

      "audio" ->
        mt = Transport.get(b, :mediaType) || "audio/mpeg"

        %{
          "type" => "text",
          "text" => "[Audio attachment (#{mt}) — not supported by this provider]"
        }

      "video" ->
        mt = Transport.get(b, :mediaType) || "video/mp4"

        %{
          "type" => "text",
          "text" => "[Video attachment (#{mt}) — not supported by this provider]"
        }

      "tool_use" ->
        %{
          "type" => "tool_use",
          "id" => to_anthropic_tool_id(to_string(Transport.get(b, :id) || "")),
          "name" => Transport.get(b, :name),
          "input" => Transport.get(b, :input) || %{}
        }

      "tool_result" ->
        raw = Transport.get(b, :content)
        content = if is_binary(raw), do: raw, else: Jason.encode!(raw)

        %{
          "type" => "tool_result",
          "tool_use_id" => to_anthropic_tool_id(to_string(Transport.get(b, :tool_use_id) || "")),
          "content" => content
        }
        |> then(fn m ->
          if Transport.get(b, :is_error), do: Map.put(m, "is_error", true), else: m
        end)

      _ ->
        nil
    end
  end

  defp maybe_put_system(body, nil, _), do: body

  defp maybe_put_system(body, text, nil), do: Map.put(body, "system", text)

  defp maybe_put_system(body, text, _cache) do
    Map.put(body, "system", [
      %{"type" => "text", "text" => text, "cache_control" => %{"type" => "ephemeral"}}
    ])
  end

  defp maybe_put_thinking_and_temp(body, nil, temp) do
    if is_number(temp), do: Map.put(body, "temperature", temp), else: body
  end

  defp maybe_put_thinking_and_temp(body, thinking, _temp) when is_map(thinking) do
    case Transport.get(thinking, :effort) do
      effort when is_binary(effort) ->
        body
        |> Map.put("thinking", %{"type" => "adaptive"})
        |> Map.put("output_config", %{"effort" => effort})

      _ ->
        budget = Transport.get(thinking, :budgetTokens) || 2048
        Map.put(body, "thinking", %{"type" => "enabled", "budget_tokens" => budget})
    end
  end

  defp maybe_put_tools(body, tools, server_tools, cache_ctrl) do
    custom =
      Enum.map(tools || [], fn t ->
        %{
          "name" => Transport.get(t, :name),
          "description" => Transport.get(t, :description) || "",
          "input_schema" =>
            Transport.get(t, :parameters) || %{"type" => "object", "properties" => %{}}
        }
      end)

    srv =
      Enum.map(server_tools || [], fn st -> Map.new(st, fn {k, v} -> {to_string(k), v} end) end)

    all = custom ++ srv

    all =
      if cache_ctrl != nil and all != [] do
        List.update_at(all, -1, &Map.put(&1, "cache_control", %{"type" => "ephemeral"}))
      else
        all
      end

    if all == [], do: body, else: Map.put(body, "tools", all)
  end

  defp maybe_put_tool_choice(body, nil), do: body
  defp maybe_put_tool_choice(body, "auto"), do: Map.put(body, "tool_choice", %{"type" => "auto"})

  defp maybe_put_tool_choice(body, "required"),
    do: Map.put(body, "tool_choice", %{"type" => "any"})

  defp maybe_put_tool_choice(body, tc) when is_map(tc) do
    case to_string(Transport.get(tc, :type)) do
      "tool" ->
        Map.put(body, "tool_choice", %{"type" => "tool", "name" => Transport.get(tc, :name)})

      "required" ->
        Map.put(body, "tool_choice", %{"type" => "any"})

      "auto" ->
        Map.put(body, "tool_choice", %{"type" => "auto"})

      _ ->
        body
    end
  end

  defp maybe_put_tool_choice(body, _), do: body

  defp parse_sse(raw_body, params, req_id, trace_id, default_model) do
    frames = Transport.parse_sse_frames(raw_body)

    init = %{
      events: [],
      resp_id: nil,
      resp_model: default_model,
      blocks: %{},
      usage: %{inputTokens: 0, outputTokens: 0},
      web_searches: 0,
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
                  handle_anthropic_sse(ev_name || payload["type"], payload, acc)
                end

              _ ->
                {:cont, acc}
            end
        end
      end)

    if state.failed do
      {:ok, Enum.reverse(state.events)}
    else
      usage =
        if state.web_searches > 0 and is_nil(state.usage[:webSearchRequests]),
          do: Map.put(state.usage, :webSearchRequests, state.web_searches),
          else: state.usage

      meta =
        Transport.build_provider_meta(
          req_id,
          state.resp_id,
          trace_id,
          state.resp_model,
          "/v1/messages"
        )

      {:ok, Enum.reverse([AI.done(usage, meta) | state.events])}
    end
  end

  defp handle_anthropic_sse("message_start", %{"message" => msg}, acc) when is_map(msg) do
    u = msg["usage"] || %{}
    usage = extract_anthropic_usage(u, acc.usage)
    ev = %{type: "usage", usage: usage}

    {:cont,
     %{
       acc
       | resp_id: msg["id"] || acc.resp_id,
         resp_model: msg["model"] || acc.resp_model,
         usage: usage,
         events: [ev | acc.events]
     }}
  end

  defp handle_anthropic_sse(
         "content_block_start",
         %{"index" => idx, "content_block" => block},
         acc
       )
       when is_map(block) do
    case block["type"] do
      "tool_use" ->
        id = block["id"]
        name = block["name"]
        blocks = Map.put(acc.blocks, idx, %{type: :tool_use, id: id, name: name, json: ""})
        ev = %{type: "tool_use_start", id: id, name: name}
        {:cont, %{acc | blocks: blocks, events: [ev | acc.events]}}

      "server_tool_use" ->
        ws = if block["name"] == "web_search", do: acc.web_searches + 1, else: acc.web_searches
        {:cont, %{acc | web_searches: ws}}

      "thinking" ->
        blocks = Map.put(acc.blocks, idx, %{type: :thinking})
        {:cont, %{acc | blocks: blocks}}

      _ ->
        {:cont, acc}
    end
  end

  defp handle_anthropic_sse("content_block_delta", %{"index" => idx, "delta" => delta}, acc)
       when is_map(delta) do
    case delta["type"] do
      "text_delta" ->
        text = delta["text"] || ""

        if text != "",
          do: {:cont, %{acc | events: [%{type: "text", content: text} | acc.events]}},
          else: {:cont, acc}

      "thinking_delta" ->
        text = delta["thinking"] || ""

        if text != "",
          do: {:cont, %{acc | events: [%{type: "thinking", content: text} | acc.events]}},
          else: {:cont, acc}

      "input_json_delta" ->
        part = delta["partial_json"] || ""

        case Map.get(acc.blocks, idx) do
          %{type: :tool_use, id: id, json: prev} = b ->
            blocks = Map.put(acc.blocks, idx, %{b | json: prev <> part})
            ev = %{type: "tool_input_delta", id: id, chars: String.length(part), text: part}
            {:cont, %{acc | blocks: blocks, events: [ev | acc.events]}}

          _ ->
            {:cont, acc}
        end

      _ ->
        {:cont, acc}
    end
  end

  defp handle_anthropic_sse("content_block_stop", %{"index" => idx}, acc) do
    case Map.get(acc.blocks, idx) do
      %{type: :tool_use, id: id, name: name, json: raw} ->
        input =
          case Jason.decode(if(raw == "", do: "{}", else: raw)) do
            {:ok, map} when is_map(map) -> map
            _ -> %{}
          end

        ev = %{type: "tool_use", id: id, name: name, input: input}
        {:cont, %{acc | events: [ev | acc.events]}}

      _ ->
        {:cont, acc}
    end
  end

  defp handle_anthropic_sse("message_delta", payload, acc) do
    u = payload["usage"] || %{}
    usage = extract_anthropic_usage(u, acc.usage)
    ev = %{type: "usage", usage: usage}
    {:cont, %{acc | usage: usage, events: [ev | acc.events]}}
  end

  defp handle_anthropic_sse("error", payload, acc) do
    err = payload["error"] || payload
    {:halt, %{acc | events: [Transport.classify_stream_error(err) | acc.events], failed: true}}
  end

  defp handle_anthropic_sse("ping", _payload, acc) do
    {:cont, %{acc | events: [%{type: "keep_alive"} | acc.events]}}
  end

  defp handle_anthropic_sse(_, _, acc), do: {:cont, acc}

  defp extract_anthropic_usage(u, prev) do
    input = u["input_tokens"] || prev[:inputTokens] || 0
    output = u["output_tokens"] || prev[:outputTokens] || 0
    cache_create = u["cache_creation_input_tokens"] || prev[:cacheCreationInputTokens]
    cache_read = u["cache_read_input_tokens"] || prev[:cacheReadInputTokens]

    thinking =
      get_in(u, ["output_tokens_details", "thinking_tokens"]) || prev[:reasoningOutputTokens]

    web_searches =
      get_in(u, ["server_tool_use", "web_search_requests"]) || prev[:webSearchRequests]

    speed = u["speed"] || if(u["service_tier"] == "priority", do: "fast") || prev[:speed]

    %{inputTokens: input, outputTokens: output}
    |> Transport.maybe_put(
      :cacheCreationInputTokens,
      if(is_integer(cache_create) and cache_create > 0, do: cache_create)
    )
    |> Transport.maybe_put(
      :cacheReadInputTokens,
      if(is_integer(cache_read) and cache_read > 0, do: cache_read)
    )
    |> Transport.maybe_put(
      :reasoningOutputTokens,
      if(is_integer(thinking) and thinking > 0, do: thinking)
    )
    |> Transport.maybe_put(
      :webSearchRequests,
      if(is_integer(web_searches) and web_searches > 0, do: web_searches)
    )
    |> Transport.maybe_put(:speed, speed)
  end

  defp parse_json(raw_body, params, req_id, trace_id, default_model) do
    with {:ok, body} <- decode_json(raw_body),
         %{"content" => blocks} <- body do
      if Transport.check_identity(body, params, req_id) == :foreign_reply do
        {:ok, [Transport.api_error_event()]}
      else
        events =
          Enum.flat_map(blocks, fn
            %{"type" => "text", "text" => text} ->
              [%{type: "text", content: text}]

            %{"type" => "thinking", "thinking" => text} ->
              [%{type: "thinking", content: text}]

            %{"type" => "tool_use", "id" => id, "name" => name, "input" => input} ->
              [%{type: "tool_use", id: id, name: name, input: input}]

            _ ->
              []
          end)

        usage = extract_anthropic_usage(body["usage"] || %{}, %{})

        meta =
          Transport.build_provider_meta(
            req_id,
            body["id"],
            trace_id,
            body["model"] || default_model,
            "/v1/messages"
          )

        {:ok, events ++ [AI.done(usage, meta)]}
      end
    else
      _ -> {:error, :provider}
    end
  end

  defp decode_json(b) when is_map(b), do: {:ok, b}
  defp decode_json(b) when is_binary(b), do: Jason.decode(b)
  defp decode_json(_), do: {:error, :invalid}
end

defmodule Molecule.AI.Google do
  @moduledoc "Google Gemini AI provider supporting SSE streaming, all 4 multimodal types, thinkingConfig, function calling with thoughtSignature, and Google Search grounding."
  @behaviour Molecule.AI
  alias Molecule.AI
  alias Molecule.AI.Transport

  @default_base_url "https://generativelanguage.googleapis.com/v1beta"
  @default_model "gemini-helium"

  def gemini_signature?(sig) when is_binary(sig),
    do: sig != "" and Regex.match?(~r/\A[A-Za-z0-9+\/_-]+={0,2}\z/, sig)

  def gemini_signature?(_), do: false

  # An allow-list on purpose: an id it does not match only sends no thinking
  # block, where a wrong match would fail the whole request. It matches by
  # version number, and gemini-helium (the successor of gemini-4-hydrogen) has
  # none, so it is named here — otherwise its effort levels were never sent.
  def supports_thinking?(model) when is_binary(model),
    do: Regex.match?(~r/gemini-2\.5|gemini-[3-9]|gemini-helium|thinking/i, model)

  def supports_thinking?(_), do: false

  @impl true
  def chat(opts, params) do
    AI.events(fn ->
      base_url =
        Transport.strip_trailing_slash(
          opts[:base_url] || System.get_env("GOOGLE_AI_BASE_URL") || @default_base_url
        )

      is_default = base_url == @default_base_url
      api_key = opts[:api_key] || opts[:token] || System.get_env("GOOGLE_AI_API_KEY")

      if is_default and api_key in [nil, ""] do
        {:error, :missing_key}
      else
        req_id = Transport.request_id(params)
        default_model = System.get_env("GOOGLE_AI_MODEL") || @default_model
        {_canonical, model} = Transport.resolve_model(opts, params, default_model)
        stream? = Transport.get(params, :stream, true) != false

        endpoint =
          if stream?,
            do: "/models/#{URI.encode(model)}:streamGenerateContent?alt=sse",
            else: "/models/#{URI.encode(model)}:generateContent"

        headers =
          [{"x-mol-request-id", req_id}]
          |> then(fn h ->
            if api_key not in [nil, ""], do: [{"x-goog-api-key", api_key} | h], else: h
          end)

        body = build_body(params, model)

        case Transport.post_with_retries(opts, params, %{
               url: base_url <> endpoint,
               headers: headers,
               body: body,
               provider: "google",
               model: model,
               retry_statuses: [429, 500, 503],
               skip_on_rate_limit_statuses: [500]
             }) do
          {:ok, _status, resp_headers, raw_body} ->
            trace_id = Transport.extract_trace_id(resp_headers)

            if Transport.sse_response?(resp_headers, raw_body) do
              parse_sse(raw_body, params, req_id, trace_id, model, endpoint)
            else
              parse_json(raw_body, params, req_id, trace_id, model, endpoint)
            end

          {:http_error, status, _headers, upstream, non_retry} ->
            {:error,
             Transport.classify_http_error(status, upstream, non_retry, auth_statuses: [401, 403])}

          {:transport_error, ev} ->
            {:error, ev}
        end
      end
    end)
  end

  defp build_body(params, model) do
    extra_body = Transport.get(params, :extraBody) || %{}
    raw_msgs = Transport.get(params, :messages) || []
    top_sys = Transport.get(params, :system)

    {inline_sys, non_sys} =
      Enum.split_with(raw_msgs, &(to_string(Transport.get(&1, :role)) == "system"))

    sys_parts =
      ([top_sys] ++ Enum.map(inline_sys, &extract_text/1))
      |> Enum.filter(&(is_binary(&1) and &1 != ""))

    tool_name_map =
      for m <- non_sys,
          content = Transport.get(m, :content),
          is_list(content),
          b <- content,
          to_string(Transport.get(b, :type)) == "tool_use",
          into: %{} do
        {to_string(Transport.get(b, :id)), Transport.get(b, :name)}
      end

    contents =
      Enum.map(non_sys, fn m ->
        role = if to_string(Transport.get(m, :role)) == "assistant", do: "model", else: "user"
        content = Transport.get(m, :content)

        parts =
          cond do
            is_binary(content) ->
              [%{"text" => content}]

            is_list(content) ->
              Enum.map(content, &format_part(&1, tool_name_map)) |> Enum.reject(&is_nil/1)

            true ->
              [%{"text" => ""}]
          end

        %{"role" => role, "parts" => parts}
      end)

    gen_cfg =
      (extra_body["generationConfig"] || %{})
      |> Map.put("maxOutputTokens", Transport.get(params, :maxTokens) || 4096)
      |> then(fn g ->
        temp = Transport.get(params, :temperature)
        if is_number(temp), do: Map.put(g, "temperature", temp), else: g
      end)
      |> then(fn g ->
        stop = Transport.get(params, :stop)
        if is_list(stop) and stop != [], do: Map.put(g, "stopSequences", stop), else: g
      end)
      |> maybe_put_thinking_config(model, Transport.get(params, :thinking))

    {tools_payload, has_google_search, has_fn_tools} =
      format_tools(Transport.get(params, :tools), Transport.get(params, :serverTools))

    extra_body
    |> Map.merge(%{
      "contents" => contents,
      "generationConfig" => gen_cfg
    })
    |> then(fn b ->
      if sys_parts != [] do
        Map.put(b, "systemInstruction", %{"parts" => [%{"text" => Enum.join(sys_parts, "\n\n")}]})
      else
        b
      end
    end)
    |> then(fn b -> if tools_payload != [], do: Map.put(b, "tools", tools_payload), else: b end)
    |> maybe_put_tool_config(Transport.get(params, :toolChoice), has_google_search, has_fn_tools)
  end

  defp extract_text(msg) do
    case Transport.get(msg, :content) do
      s when is_binary(s) ->
        s

      blocks when is_list(blocks) ->
        Enum.map_join(blocks, "\n", &(Transport.get(&1, :text) || ""))

      _ ->
        ""
    end
  end

  defp format_part(block, tool_name_map) do
    case to_string(Transport.get(block, :type)) do
      "text" ->
        %{"text" => Transport.get(block, :text) || ""}

      t when t in ["image", "document", "audio", "video"] ->
        %{
          "inlineData" => %{
            "mimeType" => Transport.get(block, :mediaType) || "application/octet-stream",
            "data" => Transport.get(block, :data) || ""
          }
        }

      "tool_use" ->
        sig = Transport.get(block, :signature)

        %{
          "functionCall" => %{
            "name" => Transport.get(block, :name),
            "args" => Transport.get(block, :input) || %{}
          },
          "thoughtSignature" =>
            if(gemini_signature?(sig), do: sig, else: "skip_thought_signature_validator")
        }

      "tool_result" ->
        id = to_string(Transport.get(block, :tool_use_id) || "")
        name = Map.get(tool_name_map, id, id)
        raw = Transport.get(block, :content)

        response =
          cond do
            is_map(raw) ->
              raw

            is_binary(raw) ->
              case Jason.decode(raw) do
                {:ok, map} when is_map(map) -> map
                _ -> %{"result" => raw}
              end

            true ->
              %{"result" => raw}
          end

        %{"functionResponse" => %{"name" => name, "response" => response}}

      _ ->
        nil
    end
  end

  defp maybe_put_thinking_config(gen_cfg, model, thinking) when is_map(thinking) do
    if supports_thinking?(model) do
      tc =
        case Transport.get(thinking, :effort) do
          effort when is_binary(effort) ->
            %{"includeThoughts" => true, "thinkingLevel" => effort}

          _ ->
            %{
              "includeThoughts" => true,
              "thinkingBudget" => Transport.get(thinking, :budgetTokens) || 2048
            }
        end

      Map.put(gen_cfg, "thinkingConfig", tc)
    else
      gen_cfg
    end
  end

  defp maybe_put_thinking_config(gen_cfg, _, _), do: gen_cfg

  defp format_tools(tools, server_tools) do
    fn_decls =
      Enum.map(tools || [], fn t ->
        %{
          "name" => Transport.get(t, :name),
          "description" => Transport.get(t, :description) || "",
          "parameters" =>
            Transport.get(t, :parameters) || %{"type" => "object", "properties" => %{}}
        }
      end)

    has_search =
      Enum.any?(server_tools || [], fn st ->
        to_string(Transport.get(st, :type)) == "google_search"
      end)

    list =
      []
      |> then(fn l ->
        if fn_decls != [], do: [%{"functionDeclarations" => fn_decls} | l], else: l
      end)
      |> then(fn l -> if has_search, do: [%{"google_search" => %{}} | l], else: l end)
      |> Enum.reverse()

    {list, has_search, fn_decls != []}
  end

  defp maybe_put_tool_config(body, tool_choice, has_search, has_fn) do
    fc_cfg =
      case tool_choice do
        "auto" ->
          %{"mode" => "AUTO"}

        "required" ->
          %{"mode" => "ANY"}

        %{} = tc ->
          case to_string(Transport.get(tc, :type)) do
            "tool" -> %{"mode" => "ANY", "allowedFunctionNames" => [Transport.get(tc, :name)]}
            "required" -> %{"mode" => "ANY"}
            "auto" -> %{"mode" => "AUTO"}
            _ -> nil
          end

        _ ->
          nil
      end

    cfg =
      %{}
      |> then(fn c -> if fc_cfg, do: Map.put(c, "functionCallingConfig", fc_cfg), else: c end)
      |> then(fn c ->
        if has_search and has_fn,
          do: Map.put(c, "includeServerSideToolInvocations", true),
          else: c
      end)

    if map_size(cfg) > 0, do: Map.put(body, "toolConfig", cfg), else: body
  end

  defp parse_sse(raw_body, params, req_id, trace_id, model, endpoint) do
    frames = Transport.parse_sse_frames(raw_body)

    init = %{
      events: [],
      call_seq: 0,
      resp_id: nil,
      resp_model: model,
      invoked_searches: 0,
      grounded_searches: 0,
      usage: %{inputTokens: 0, outputTokens: 0},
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

          {:frame, _ev, data} ->
            case Jason.decode(data) do
              {:ok, payload} when is_map(payload) ->
                cond do
                  Transport.check_identity(payload, params, req_id) == :foreign_reply ->
                    {:halt,
                     %{acc | events: [Transport.api_error_event() | acc.events], failed: true}}

                  payload["error"] != nil ->
                    {:halt,
                     %{
                       acc
                       | events: [Transport.classify_stream_error(payload["error"]) | acc.events],
                         failed: true
                     }}

                  true ->
                    {:cont, process_gemini_chunk(payload, acc)}
                end

              _ ->
                {:cont, acc}
            end
        end
      end)

    if state.failed do
      {:ok, Enum.reverse(state.events)}
    else
      usage = attach_gemini_searches(state.usage, state.invoked_searches, state.grounded_searches)

      meta =
        Transport.build_provider_meta(req_id, state.resp_id, trace_id, state.resp_model, endpoint)

      {:ok, Enum.reverse([AI.done(usage, meta) | state.events])}
    end
  end

  defp parse_json(raw_body, params, req_id, trace_id, model, endpoint) do
    with {:ok, payload} <- decode_json(raw_body),
         true <- is_map(payload) do
      cond do
        Transport.check_identity(payload, params, req_id) == :foreign_reply ->
          {:ok, [Transport.api_error_event()]}

        payload["error"] != nil ->
          {:ok, [Transport.classify_stream_error(payload["error"])]}

        true ->
          init = %{
            events: [],
            call_seq: 0,
            resp_id: nil,
            resp_model: model,
            invoked_searches: 0,
            grounded_searches: 0,
            usage: %{inputTokens: 0, outputTokens: 0},
            failed: false
          }

          state = process_gemini_chunk(payload, init)

          usage =
            attach_gemini_searches(state.usage, state.invoked_searches, state.grounded_searches)

          meta =
            Transport.build_provider_meta(
              req_id,
              state.resp_id,
              trace_id,
              state.resp_model,
              endpoint
            )

          {:ok, Enum.reverse([AI.done(usage, meta) | state.events])}
      end
    else
      _ -> {:error, :provider}
    end
  end

  defp process_gemini_chunk(payload, acc) do
    acc = %{
      acc
      | resp_id: payload["responseId"] || acc.resp_id,
        resp_model: payload["modelVersion"] || acc.resp_model
    }

    cand = List.first(payload["candidates"] || []) || %{}
    parts = get_in(cand, ["content", "parts"]) || []

    acc =
      Enum.reduce(parts, acc, fn part, s ->
        cond do
          is_binary(part["text"]) and part["text"] != "" ->
            type = if part["thought"] == true, do: "thinking", else: "text"
            %{s | events: [%{type: type, content: part["text"]} | s.events]}

          is_map(part["toolCall"]) and part["toolCall"]["toolType"] == "GOOGLE_SEARCH_WEB" ->
            queries = get_in(part, ["toolCall", "args", "queries"]) || []
            n = max(1, length(queries))
            %{s | invoked_searches: s.invoked_searches + n}

          is_map(part["functionCall"]) ->
            fc = part["functionCall"]
            seq = s.call_seq + 1
            id = "call_#{seq}"
            name = fc["name"] || ""
            args = fc["args"] || %{}
            start_ev = %{type: "tool_use_start", id: id, name: name}

            use_ev =
              %{type: "tool_use", id: id, name: name, input: args}
              |> Transport.maybe_put(:signature, part["thoughtSignature"])

            %{s | call_seq: seq, events: [use_ev, start_ev | s.events]}

          true ->
            s
        end
      end)

    grounded =
      case get_in(cand, ["groundingMetadata", "webSearchQueries"]) do
        q when is_list(q) -> max(acc.grounded_searches, length(q))
        _ -> acc.grounded_searches
      end

    acc = %{acc | grounded_searches: grounded}

    case payload["usageMetadata"] do
      u when is_map(u) ->
        usage =
          normalize_gemini_usage(u)
          |> attach_gemini_searches(acc.invoked_searches, acc.grounded_searches)

        %{acc | usage: usage, events: [%{type: "usage", usage: usage} | acc.events]}

      _ ->
        acc
    end
  end

  defp normalize_gemini_usage(u) do
    prompt = u["promptTokenCount"] || 0
    cached = u["cachedContentTokenCount"] || 0
    candidates = u["candidatesTokenCount"] || 0
    thoughts = u["thoughtsTokenCount"] || 0

    %{
      inputTokens: max(0, prompt - cached),
      outputTokens: candidates + thoughts
    }
    |> Transport.maybe_put(:reasoningOutputTokens, if(thoughts > 0, do: thoughts))
    |> Transport.maybe_put(:meteredOutputTokens, if(thoughts > 0, do: candidates))
    |> Transport.maybe_put(:cacheReadInputTokens, if(cached > 0, do: cached))
  end

  defp attach_gemini_searches(usage, invoked, grounded) do
    ws = max(invoked, grounded)
    if ws > 0, do: Map.put(usage, :webSearchRequests, ws), else: usage
  end

  defp decode_json(b) when is_map(b), do: {:ok, b}
  defp decode_json(b) when is_binary(b), do: Jason.decode(b)
  defp decode_json(_), do: {:error, :invalid}
end

defmodule Molecule.AI.Compatible do
  @moduledoc """
  Unified OpenAI-compatible + Responses-routed engine covering OpenAI, Local, MiniMax,
  Alibaba, DeepSeek, Moonshot, xAI, and Zhipu.
  """
  @behaviour Molecule.AI
  require Logger
  alias Molecule.AI
  alias Molecule.AI.{Responses, Transport}

  @providers %{
    "openai" => {"OPENAI_API_KEY", "https://api.openai.com/v1"},
    "deepseek" => {"DEEPSEEK_API_KEY", "https://api.deepseek.com/v1"},
    "xai" => {"XAI_API_KEY", "https://api.x.ai/v1"},
    "moonshot" => {"MOONSHOT_API_KEY", "https://api.moonshot.ai/v1"},
    "alibaba" => {"DASHSCOPE_API_KEY", "https://dashscope-us.aliyuncs.com/compatible-mode/v1"},
    "zhipu" => {"ZHIPU_API_KEY", "https://api.z.ai/api/paas/v4"}
  }

  @defaults %{
    "openai" => "gpt-6-luna",
    "deepseek" => "deepseek-flash",
    "alibaba" => "qwen4-max",
    "moonshot" => "kimi-k3.1-pro-highspeed",
    "xai" => "grok-4.7",
    "zhipu" => "glm-5.4",
    "local" => "llama3.1",
    "minimax" => "minimax-m4"
  }

  # The reasoning_effort levels a Kimi K3 model accepts. Source: the provider's own Model
  # Parameter Reference (platform.kimi.ai/docs/api/models-overview), read 2026-12-28:
  # kimi-k3.2-flash adds medium and xhigh to the three levels of every other kimi-k3 id.
  # Only a listed level is sent: Moonshot answers an undocumented one with 200 and ignores it,
  # so the turn would run at the upstream default, max.
  @kimi_k3_effort_levels ["low", "high", "max"]
  @kimi_k3_2_flash_effort_levels ["low", "medium", "high", "xhigh", "max"]

  @openai_quota_codes MapSet.new([
                        "insufficient_quota",
                        "credit_balance_exhausted",
                        "organization_spend_limit_exceeded",
                        "project_spend_limit_exceeded",
                        "organization_usage_limit_exceeded"
                      ])

  @zhipu_quota_codes MapSet.new(~w(1113 1308 1310 1316 1317 1318 1319 1320 1321))

  @alibaba_official_hosts MapSet.new([
                            "dashscope.aliyuncs.com",
                            "cn-hongkong.dashscope.aliyuncs.com",
                            "dashscope-intl.aliyuncs.com",
                            "dashscope-us.aliyuncs.com"
                          ])

  def providers, do: Map.keys(@providers)

  def list_models(name) do
    {key, base} = Map.fetch!(@providers, name)

    with {:ok, token} <- Molecule.Services.credential([], key),
         {:ok, %{"data" => models}} when is_list(models) <-
           Molecule.Services.request([], url: base <> "/models", auth: {:bearer, token}) do
      {:ok, Enum.map(models, & &1["id"])}
    else
      {:error, reason} -> {:error, reason}
      _ -> {:error, :invalid_response}
    end
  end

  def minimax_model_line(canonical) when is_binary(canonical) do
    lower = String.downcase(canonical)

    cond do
      Regex.match?(~r/\Aminimax-m4|\Aminimax-m3\.1/, lower) ->
        :effort

      Regex.match?(~r/\Aminimax-m3/, lower) ->
        :m3

      Regex.match?(~r/\Aminimax-m2/, lower) ->
        :m2

      Regex.match?(~r/\Aminimax-m\d/, lower) ->
        raise ArgumentError, "Unknown MiniMax model line: #{canonical}"

      true ->
        :m2
    end
  end

  def estimate_deepseek_image_tokens(opts, image) when is_map(image) do
    base = opts[:base_url] || System.get_env("DEEPSEEK_BASE_URL") || "https://api.deepseek.com"

    path =
      opts[:completions_path] || System.get_env("DEEPSEEK_COMPLETIONS_PATH") ||
        "/v1/chat/completions"

    resolved = Transport.strip_trailing_slash(base) <> path
    uri = URI.parse(resolved)

    official_url? =
      uri.scheme == "https" and
        uri.host == "api.deepseek.com" and
        uri.port in [nil, 443] and
        uri.userinfo == nil and
        uri.query == nil and
        uri.fragment == nil and
        uri.path in ["/v1/chat/completions", "/chat/completions"]

    raw_model = Transport.get(image, :model) || opts[:default_model] || "deepseek-flash"
    mapped = Map.get(opts[:model_map] || %{}, raw_model, raw_model)
    mt = String.downcase(to_string(Transport.get(image, :mediaType) || ""))

    if official_url? and mapped in ["deepseek-flash", "deepseek-v4-flash-vision-exp"] and
         mt in ["image/jpeg", "image/png", "image/gif", "image/webp"] do
      %{known: true, upperBoundTokens: 1024}
    else
      %{known: false}
    end
  end

  @impl true
  def chat(opts, params) do
    provider = Keyword.fetch!(opts, :provider)
    {_canonical, model} = resolve_provider_model(provider, opts, params)
    {base_url, completions_path} = resolve_endpoints(provider, opts)
    host = Transport.hostname(base_url)
    server_tools = Transport.get(params, :serverTools) || []
    has_server_tools = is_list(server_tools) and server_tools != []

    use_responses? =
      case provider do
        "openai" ->
          opts[:api] == :responses or
            (opts[:api] != :chat_completions and Keyword.get(opts, :default_responses, false) and
               host == "api.openai.com")

        "minimax" ->
          has_server_tools and host in ["api.minimax.io", "api.minimaxi.com"]

        "alibaba" ->
          has_server_tools and official_alibaba_host?(host)

        "moonshot" ->
          has_server_tools and host in ["api.moonshot.ai", "api.moonshot.cn"]

        "xai" ->
          has_server_tools and host == "api.x.ai"

        _ ->
          false
      end

    if use_responses? do
      chat_responses(provider, opts, params, base_url, model)
    else
      chat_completions(provider, opts, params, base_url, completions_path)
    end
  end

  defp official_alibaba_host?(host) do
    MapSet.member?(@alibaba_official_hosts, host) or String.ends_with?(host, ".maas.aliyuncs.com")
  end

  defp resolve_provider_model("local", opts, params) do
    default = System.get_env("LOCAL_AI_MODEL") || @defaults["local"]
    Transport.resolve_model(opts, params, default)
  end

  defp resolve_provider_model(provider, opts, params) do
    Transport.resolve_model(opts, params, Map.fetch!(@defaults, provider))
  end

  # The catalog id decides which reasoning_effort levels a Kimi K3 model is sent (see the
  # module attributes above).
  defp moonshot_effort_levels("kimi-k3.2-flash"), do: @kimi_k3_2_flash_effort_levels
  defp moonshot_effort_levels(_catalog_model), do: @kimi_k3_effort_levels

  defp resolve_endpoints("openai", opts) do
    base = opts[:base_url] || System.get_env("OPENAI_BASE_URL") || "https://api.openai.com"
    {Transport.strip_trailing_slash(base), "/v1/chat/completions"}
  end

  defp resolve_endpoints("local", opts) do
    base =
      opts[:base_url] || System.get_env("LOCAL_AI_BASE_URL") ||
        System.get_env("OLLAMA_BASE_URL") || "http://localhost:11434/v1"

    {Transport.strip_trailing_slash(base), "/chat/completions"}
  end

  defp resolve_endpoints("minimax", opts) do
    base = opts[:base_url] || System.get_env("MINIMAX_BASE_URL") || "https://api.minimax.io"

    path =
      opts[:completions_path] || System.get_env("MINIMAX_COMPLETIONS_PATH") ||
        "/v1/chat/completions"

    {Transport.strip_trailing_slash(base), path}
  end

  defp resolve_endpoints("alibaba", opts) do
    base =
      opts[:base_url] || System.get_env("DASHSCOPE_BASE_URL") ||
        "https://dashscope-us.aliyuncs.com/compatible-mode"

    path =
      opts[:completions_path] || System.get_env("DASHSCOPE_COMPLETIONS_PATH") ||
        "/v1/chat/completions"

    {Transport.strip_trailing_slash(base), path}
  end

  defp resolve_endpoints("deepseek", opts) do
    base = opts[:base_url] || System.get_env("DEEPSEEK_BASE_URL") || "https://api.deepseek.com"

    path =
      opts[:completions_path] || System.get_env("DEEPSEEK_COMPLETIONS_PATH") ||
        "/v1/chat/completions"

    {Transport.strip_trailing_slash(base), path}
  end

  defp resolve_endpoints("moonshot", opts) do
    base = opts[:base_url] || System.get_env("MOONSHOT_BASE_URL") || "https://api.moonshot.ai"

    path =
      opts[:completions_path] || System.get_env("MOONSHOT_COMPLETIONS_PATH") ||
        "/v1/chat/completions"

    {Transport.strip_trailing_slash(base), path}
  end

  defp resolve_endpoints("xai", opts) do
    base = opts[:base_url] || System.get_env("XAI_BASE_URL") || "https://api.x.ai"
    {Transport.strip_trailing_slash(base), "/v1/chat/completions"}
  end

  defp resolve_endpoints("zhipu", opts) do
    base = opts[:base_url] || System.get_env("ZHIPU_BASE_URL") || "https://api.z.ai/api/paas"

    path =
      opts[:completions_path] || System.get_env("ZHIPU_COMPLETIONS_PATH") ||
        "/v4/chat/completions"

    {Transport.strip_trailing_slash(base), path}
  end

  defp resolve_api_key("local", opts) do
    {:ok, opts[:api_key] || opts[:token] || System.get_env("LOCAL_AI_API_KEY")}
  end

  defp resolve_api_key("openai", opts) do
    base = opts[:base_url] || System.get_env("OPENAI_BASE_URL") || "https://api.openai.com"
    key = opts[:api_key] || opts[:token] || System.get_env("OPENAI_API_KEY")

    if Transport.hostname(base) == "api.openai.com" and key in [nil, ""],
      do: {:error, :missing_key},
      else: {:ok, key}
  end

  defp resolve_api_key("alibaba", opts) do
    key =
      opts[:api_key] || opts[:token] || System.get_env("DASHSCOPE_API_KEY") ||
        System.get_env("ALIBABA_API_KEY")

    if key in [nil, ""], do: {:error, :missing_key}, else: {:ok, key}
  end

  defp resolve_api_key(provider, opts) do
    env_key =
      case provider do
        "minimax" -> "MINIMAX_API_KEY"
        "deepseek" -> "DEEPSEEK_API_KEY"
        "moonshot" -> "MOONSHOT_API_KEY"
        "xai" -> "XAI_API_KEY"
        "zhipu" -> "ZHIPU_API_KEY"
      end

    key = opts[:api_key] || opts[:token] || System.get_env(env_key)
    if key in [nil, ""], do: {:error, :missing_key}, else: {:ok, key}
  end

  defp non_retryable_fn(provider, opts, base_url) do
    case provider do
      "openai" ->
        host = Transport.hostname(base_url)

        semantics =
          opts[:quota_semantics] ||
            if(host == "api.openai.com" or String.ends_with?(host, ".openai.azure.com"),
              do: :openai,
              else: :retryable
            )

        fn status, upstream ->
          semantics == :openai and status == 429 and
            MapSet.member?(@openai_quota_codes, to_string(upstream[:code]))
        end

      "alibaba" ->
        fn status, upstream -> status == 429 and upstream[:type] == "BudgetLimitExceeded" end

      "moonshot" ->
        fn status, upstream ->
          status == 429 and upstream[:type] == "exceeded_current_quota_error" and
            opts[:rate_limit_retries] != :until_aborted
        end

      "zhipu" ->
        fn status, upstream ->
          status == 429 and MapSet.member?(@zhipu_quota_codes, to_string(upstream[:code]))
        end

      _ ->
        fn _, _ -> false end
    end
  end

  defp chat_responses(provider, opts, params, base_url, model) do
    case resolve_api_key(provider, opts) do
      {:error, _} ->
        AI.events(fn -> {:error, :missing_key} end)

      {:ok, token} ->
        headers =
          if token not in [nil, ""], do: [{"authorization", "Bearer #{token}"}], else: []

        # The Kimi K3 effort allow-list is read from the CATALOG id; only the mapped one rides the wire.
        moonshot_effort_filter =
          if provider == "moonshot",
            do: moonshot_effort_levels(elem(resolve_provider_model(provider, opts, params), 0)),
            else: nil

        cfg =
          case provider do
            "openai" ->
              [
                provider: "openai",
                base_url: base_url,
                model: model,
                headers: headers,
                system_mode: :developer_input,
                include_reasoning: true,
                replay_prefix: "openai-responses-items:v1:",
                user_field: :safety_identifier,
                non_retryable?: non_retryable_fn("openai", opts, base_url)
              ]

            "minimax" ->
              [
                provider: "minimax",
                base_url: base_url,
                model: model,
                headers: headers,
                system_mode: :instructions,
                user_field: :user,
                allow_temperature: false,
                mol_request_id_metadata: true,
                trace_headers: ["x-ds-trace-id"]
              ]

            "alibaba" ->
              [
                provider: "alibaba",
                base_url: base_url,
                model: model,
                headers: headers,
                system_mode: :instructions,
                replay_prefix: "alibaba-responses-items:v1:",
                user_field: :user,
                trace_headers: ["x-ds-trace-id"],
                context_regex:
                  ~r/context.?length|too many tokens|maximum context|Range of input|InvalidParameter/i,
                non_retryable?: non_retryable_fn("alibaba", opts, base_url)
              ]

            "moonshot" ->
              [
                provider: "moonshot",
                base_url: base_url,
                model: model,
                headers: headers,
                system_mode: :instructions,
                replay_prefix: "moonshot-responses-items:v1:",
                user_field: :safety_identifier,
                allow_temperature: false,
                allow_tool_choice: false,
                effort_filter: moonshot_effort_filter,
                timeout: 900_000,
                trace_headers: ["x-ds-trace-id"],
                non_retryable?: non_retryable_fn("moonshot", opts, base_url)
              ]

            "xai" ->
              [
                provider: "xai",
                base_url: base_url,
                model: model,
                headers: headers,
                system_mode: :instructions,
                replay_prefix: "xai-responses-items:v1:",
                user_field: :user,
                trace_headers: ["x-ds-trace-id"]
              ]
          end

        Responses.chat(opts, params, cfg)
    end
  end

  defp chat_completions(provider, opts, params, base_url, completions_path) do
    # Eagerly validate unknown minimax-mN line before returning stream
    minimax_line =
      if provider == "minimax" do
        {canonical, _} = resolve_provider_model(provider, opts, params)
        minimax_model_line(canonical)
      end

    AI.events(fn ->
      with {:ok, token} <- resolve_api_key(provider, opts) do
        req_id = Transport.request_id(params)
        {canonical, model} = resolve_provider_model(provider, opts, params)
        stream? = Transport.get(params, :stream, true) != false
        url = base_url <> completions_path

        headers =
          [{"x-mol-request-id", req_id}]
          |> then(fn h ->
            if token not in [nil, ""], do: [{"authorization", "Bearer #{token}"} | h], else: h
          end)

        body = build_cc_body(provider, opts, params, canonical, model, stream?, minimax_line)

        trace_headers =
          if provider in ["deepseek", "minimax", "alibaba", "moonshot", "xai", "zhipu"],
            do: ["x-ds-trace-id"],
            else: []

        timeout = if provider == "moonshot", do: 900_000, else: 300_000

        case Transport.post_with_retries(opts, params, %{
               url: url,
               headers: headers,
               body: body,
               provider: provider,
               model: model,
               timeout: timeout,
               non_retryable?: non_retryable_fn(provider, opts, base_url)
             }) do
          {:ok, _status, resp_headers, raw_body} ->
            trace_id = Transport.extract_trace_id(resp_headers, trace_headers)

            if Transport.sse_response?(resp_headers, raw_body) do
              parse_cc_sse(provider, raw_body, params, req_id, trace_id, model, completions_path)
            else
              parse_cc_json(provider, raw_body, params, req_id, trace_id, model, completions_path)
            end

          {:http_error, status, _headers, upstream, non_retry} ->
            {:error,
             Transport.classify_http_error(status, upstream, non_retry,
               context_regex:
                 if(provider == "alibaba",
                   do:
                     ~r/context.?length|too many tokens|maximum context|Range of input|InvalidParameter/i
                 ),
               custom_classifier: cc_custom_classifier(provider)
             )}

          {:transport_error, ev} ->
            {:error, ev}
        end
      end
    end)
  end

  defp cc_custom_classifier("local") do
    fn
      404, _, _ ->
        Transport.error_event(
          "Local AI endpoint or model not found. Is the server running and the model pulled?",
          "ai.error.modelNotFound"
        )

      _, _, _ ->
        nil
    end
  end

  defp cc_custom_classifier("deepseek") do
    fn
      402, _, _ ->
        Transport.error_event(
          "AI provider credit balance is too low.",
          "ai.error.creditBalanceLow"
        )

      _, _, _ ->
        nil
    end
  end

  defp cc_custom_classifier("xai") do
    fn
      400, %{message: msg}, _ when is_binary(msg) ->
        if Regex.match?(~r/invalid_image|image dimensions|image.*too small/i, msg) do
          Transport.error_event(
            "Image attachment was rejected by AI provider.",
            "ai.error.invalidImage"
          )
        end

      _, _, _ ->
        nil
    end
  end

  defp cc_custom_classifier(_), do: nil

  defp build_cc_body(provider, opts, params, canonical, model, stream?, minimax_line) do
    thinking = Transport.get(params, :thinking)
    temp = Transport.get(params, :temperature)
    max_tokens = Transport.get(params, :maxTokens) || 4096
    end_user = Transport.get(params, :endUserId)
    raw_extra = Transport.get(params, :extraBody) || %{}

    extra =
      case provider do
        "xai" ->
          %{}

        "local" ->
          Map.drop(raw_extra, ["tools", "tool_choice", "stream_options", "max_completion_tokens"])

        _ ->
          raw_extra
      end

    messages =
      Transport.format_openai_messages(params,
        cache_control: provider in ["minimax", "alibaba"],
        allow_images: provider != "minimax" or minimax_line != :m2,
        always_reasoning_content: provider == "deepseek" and thinking != nil,
        tool_turn_reasoning: provider == "moonshot"
      )

    token_key =
      if provider in ["local", "deepseek"], do: "max_tokens", else: "max_completion_tokens"

    base =
      extra
      |> Map.merge(%{
        "model" => model,
        "messages" => messages,
        token_key => max_tokens,
        "stream" => stream?
      })
      |> then(fn b ->
        if stream?, do: Map.put(b, "stream_options", %{"include_usage" => true}), else: b
      end)
      |> maybe_put_cc_user(provider, end_user)
      |> apply_provider_cc_options(
        provider,
        opts,
        params,
        canonical,
        thinking,
        temp,
        minimax_line
      )

    base
  end

  defp maybe_put_cc_user(body, _provider, uid) when uid in [nil, ""], do: body
  defp maybe_put_cc_user(body, "openai", uid), do: Map.put(body, "safety_identifier", uid)
  defp maybe_put_cc_user(body, _, uid), do: Map.put(body, "user", uid)

  defp apply_provider_cc_options(
         body,
         provider,
         opts,
         params,
         canonical,
         thinking,
         temp,
         minimax_line
       ) do
    tools = Transport.format_openai_tools(Transport.get(params, :tools))
    server_tools = Transport.get(params, :serverTools) || []
    tool_choice = Transport.format_openai_tool_choice(Transport.get(params, :toolChoice))

    body =
      case provider do
        "openai" ->
          body
          |> then(fn b -> if is_number(temp), do: Map.put(b, "temperature", temp), else: b end)
          |> then(fn b ->
            effort = is_map(thinking) && Transport.get(thinking, :effort)
            if is_binary(effort), do: Map.put(b, "reasoning_effort", effort), else: b
          end)
          |> put_if_nonempty("tools", tools)
          |> Transport.maybe_put("tool_choice", tool_choice)

        "local" ->
          stop =
            case Transport.get(params, :stop) do
              list when is_list(list) and list != [] -> Enum.take(list, 4)
              _ -> nil
            end

          body
          |> then(fn b -> if is_number(temp), do: Map.put(b, "temperature", temp), else: b end)
          |> Transport.maybe_put("stop", stop)
          |> then(fn b ->
            effort = is_map(thinking) && Transport.get(thinking, :effort)
            if is_binary(effort), do: Map.put(b, "reasoning_effort", effort), else: b
          end)
          |> put_if_nonempty("tools", tools)
          |> Transport.maybe_put("tool_choice", tool_choice)

        "minimax" ->
          body = Map.put(body, "reasoning_split", true)

          body =
            case minimax_line do
              :effort ->
                if is_map(thinking) do
                  b = Map.put(body, "thinking", %{"type" => "adaptive"})
                  effort = Transport.get(thinking, :effort)
                  if is_binary(effort), do: Map.put(b, "reasoning_effort", effort), else: b
                else
                  if is_number(temp), do: Map.put(body, "temperature", temp), else: body
                end

              :m3 ->
                if is_map(thinking) do
                  Map.put(body, "thinking", %{"type" => "adaptive"})
                else
                  body
                  |> Map.put("thinking", %{"type" => "disabled"})
                  |> Map.put("chat_template_kwargs", %{"enable_thinking" => false})
                  |> then(fn b ->
                    if is_number(temp), do: Map.put(b, "temperature", temp), else: b
                  end)
                end

              :m2 ->
                if is_number(temp) and is_nil(thinking),
                  do: Map.put(body, "temperature", temp),
                  else: body
            end

          body
          |> put_if_nonempty("tools", tools)
          |> Transport.maybe_put("tool_choice", tool_choice)

        "alibaba" ->
          forced_tool? = tool_choice != nil and tool_choice != "auto"

          body =
            cond do
              is_map(thinking) ->
                body
                |> Map.put("enable_thinking", true)
                |> Map.put("thinking_budget", Transport.get(thinking, :budgetTokens) || 2048)

              forced_tool? ->
                body
                |> Map.put("enable_thinking", false)
                |> Map.put("chat_template_kwargs", %{"enable_thinking" => false})
                |> then(fn b ->
                  if is_number(temp), do: Map.put(b, "temperature", temp), else: b
                end)

              true ->
                if is_number(temp), do: Map.put(body, "temperature", temp), else: body
            end

          body
          |> put_if_nonempty("tools", tools)
          |> Transport.maybe_put("tool_choice", tool_choice)

        "deepseek" ->
          mapped_server =
            if tools != [] and is_nil(thinking) do
              []
            else
              Enum.map(server_tools, fn st ->
                type = to_string(Transport.get(st, :type))
                mapped_type = if type == "web_search", do: "deepseek_web_search", else: type

                st
                |> Map.new(fn {k, v} -> {to_string(k), v} end)
                |> Map.delete("name")
                |> Map.put("type", mapped_type)
              end)
            end

          effective_choice =
            if is_map(thinking) and tool_choice != nil and tool_choice != "auto",
              do: "auto",
              else: tool_choice

          stop =
            case Transport.get(params, :stop) do
              list when is_list(list) ->
                cleaned = Enum.filter(list, &(is_binary(&1) and &1 != "")) |> Enum.take(16)
                if cleaned != [], do: cleaned

              _ ->
                nil
            end

          body =
            if is_map(thinking) do
              budget = Transport.get(thinking, :budgetTokens) || 4096

              effort =
                Transport.get(thinking, :effort) || if(budget >= 12_000, do: "max", else: "high")

              body
              |> Map.put("thinking", %{"type" => "enabled"})
              |> Map.put("reasoning_effort", effort)
            else
              body
              |> Map.put("thinking", %{"type" => "disabled"})
              |> then(fn b ->
                if is_number(temp), do: Map.put(b, "temperature", temp), else: b
              end)
            end

          body
          |> Transport.maybe_put("stop", stop)
          |> put_if_nonempty("tools", tools ++ mapped_server)
          |> Transport.maybe_put("tool_choice", effective_choice)

        "moonshot" ->
          lower = String.downcase(canonical)
          env_effort = System.get_env("KIMI_REASONING_EFFORT", "disabled")

          body =
            cond do
              String.starts_with?(lower, "kimi-k3") ->
                effort = is_map(thinking) && Transport.get(thinking, :effort)

                if effort in moonshot_effort_levels(lower),
                  do: Map.put(body, "reasoning_effort", effort),
                  else: body

              String.starts_with?(lower, "kimi-k2.7-code") ->
                body

              is_map(thinking) ->
                budget = Transport.get(thinking, :budgetTokens) || 4096

                effort =
                  Transport.get(thinking, :effort) || if(budget >= 8000, do: "high", else: "low")

                Map.put(body, "reasoning_effort", effort)

              env_effort in ["minimal", "low", "medium", "high"] ->
                Map.put(body, "reasoning_effort", env_effort)

              true ->
                Map.put(body, "thinking", %{"type" => "disabled"})
            end

          body
          |> then(fn b -> if is_number(temp), do: Map.put(b, "temperature", temp), else: b end)
          |> put_if_nonempty("tools", tools)
          |> Transport.maybe_put("tool_choice", tool_choice)

        "xai" ->
          body =
            if is_map(thinking) do
              effort = Transport.get(thinking, :effort)
              if is_binary(effort), do: Map.put(body, "reasoning_effort", effort), else: body
            else
              if is_number(temp), do: Map.put(body, "temperature", temp), else: body
            end

          body
          |> put_if_nonempty("tools", tools)
          |> Transport.maybe_put("tool_choice", tool_choice)

        "zhipu" ->
          supports_srv = Keyword.get(opts, :supports_server_tools, true)

          mapped_srv =
            if supports_srv do
              Enum.map(server_tools, fn st ->
                m = Map.new(st, fn {k, v} -> {to_string(k), v} end)
                type = m["type"]
                rest = Map.drop(m, ["type", "name"])

                %{
                  "type" => type,
                  type => Map.merge(%{"enable" => true, "search_result" => true}, rest)
                }
              end)
            else
              []
            end

          body =
            if is_map(thinking) do
              effort = Transport.get(thinking, :effort)
              if is_binary(effort), do: Map.put(body, "reasoning_effort", effort), else: body
            else
              if is_number(temp), do: Map.put(body, "temperature", temp), else: body
            end

          body
          |> put_if_nonempty("tools", tools ++ mapped_srv)
          |> Transport.maybe_put("tool_choice", tool_choice)
      end

    body
  end

  defp put_if_nonempty(map, _k, []), do: map
  defp put_if_nonempty(map, k, list), do: Map.put(map, k, list)

  # --- Chat Completions SSE Parsing ---

  defp parse_cc_sse(provider, raw_body, params, req_id, trace_id, default_model, endpoint) do
    frames = Transport.parse_sse_frames(raw_body)

    init = %{
      events: [],
      resp_id: nil,
      resp_model: default_model,
      tool_calls: %{},
      finish_reason: nil,
      usage: %{inputTokens: 0, outputTokens: 0},
      web_searches: 0,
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

          {:frame, _ev, data} ->
            case Jason.decode(data) do
              {:ok, payload} when is_map(payload) ->
                cond do
                  Transport.check_identity(payload, params, req_id) == :foreign_reply ->
                    {:halt,
                     %{acc | events: [Transport.api_error_event() | acc.events], failed: true}}

                  payload["error"] != nil ->
                    {:halt,
                     %{
                       acc
                       | events: [Transport.classify_stream_error(payload["error"]) | acc.events],
                         failed: true
                     }}

                  true ->
                    {:cont, process_cc_chunk(provider, payload, acc)}
                end

              _ ->
                {:cont, acc}
            end
        end
      end)

    if state.failed do
      {:ok, Enum.reverse(state.events)}
    else
      finalize_cc_stream(provider, state, req_id, trace_id, endpoint)
    end
  end

  defp process_cc_chunk(provider, payload, acc) do
    acc = %{
      acc
      | resp_id: payload["id"] || acc.resp_id,
        resp_model: payload["model"] || acc.resp_model
    }

    ws =
      cond do
        provider == "zhipu" and is_list(payload["web_search"]) and payload["web_search"] != [] ->
          max(acc.web_searches, 1)

        true ->
          acc.web_searches
      end

    acc = %{acc | web_searches: ws}

    acc =
      case List.first(payload["choices"] || []) do
        %{} = choice ->
          delta = choice["delta"] || %{}
          fr = choice["finish_reason"] || acc.finish_reason
          acc = %{acc | finish_reason: fr}

          acc =
            case delta["reasoning_content"] || delta["reasoning"] do
              r when is_binary(r) and r != "" ->
                %{acc | events: [%{type: "thinking", content: r} | acc.events]}

              _ ->
                acc
            end

          acc =
            case delta["content"] do
              t when is_binary(t) and t != "" ->
                %{acc | events: [%{type: "text", content: t} | acc.events]}

              _ ->
                acc
            end

          Enum.reduce(delta["tool_calls"] || [], acc, fn tc, s ->
            idx = tc["index"] || 0
            existing = Map.get(s.tool_calls, idx)
            fn_part = tc["function"] || %{}
            id = tc["id"] || (existing && existing.id) || "call_#{idx}"
            name = fn_part["name"] || (existing && existing.name) || ""
            arg_delta = fn_part["arguments"] || ""

            {s, updated} =
              if existing == nil do
                start_ev = %{type: "tool_use_start", id: id, name: name}
                {%{s | events: [start_ev | s.events]}, %{id: id, name: name, args: ""}}
              else
                {s, existing}
              end

            {s, updated} =
              if arg_delta != "" do
                delta_ev = %{
                  type: "tool_input_delta",
                  id: updated.id,
                  chars: String.length(arg_delta),
                  text: arg_delta
                }

                {%{s | events: [delta_ev | s.events]},
                 %{updated | args: updated.args <> arg_delta}}
              else
                {s, updated}
              end

            %{s | tool_calls: Map.put(s.tool_calls, idx, updated)}
          end)

        _ ->
          acc
      end

    case payload["usage"] do
      u when is_map(u) ->
        usage = extract_cc_usage(provider, u, acc.web_searches)
        %{acc | usage: usage, events: [%{type: "usage", usage: usage} | acc.events]}

      _ ->
        acc
    end
  end

  defp finalize_cc_stream(provider, state, req_id, trace_id, endpoint) do
    sorted_calls =
      state.tool_calls
      |> Enum.sort_by(&elem(&1, 0))
      |> Enum.map(&elem(&1, 1))

    if provider == "deepseek" do
      case validate_deepseek_completion(state.finish_reason, sorted_calls) do
        {:error, ev} ->
          {:ok, Enum.reverse([ev | state.events])}

        {:ok, tool_events} ->
          usage = attach_ws(state.usage, state.web_searches)

          meta =
            Transport.build_provider_meta(
              req_id,
              state.resp_id,
              trace_id,
              state.resp_model,
              endpoint
            )

          {:ok, Enum.reverse([AI.done(usage, meta) | Enum.reverse(tool_events) ++ state.events])}
      end
    else
      tool_events =
        Enum.map(sorted_calls, fn c ->
          input =
            case Jason.decode(if(c.args == "", do: "{}", else: c.args)) do
              {:ok, map} when is_map(map) -> map
              _ -> %{}
            end

          %{type: "tool_use", id: c.id, name: c.name, input: input}
        end)

      usage = attach_ws(state.usage, state.web_searches)

      meta =
        Transport.build_provider_meta(req_id, state.resp_id, trace_id, state.resp_model, endpoint)

      {:ok, Enum.reverse([AI.done(usage, meta) | Enum.reverse(tool_events) ++ state.events])}
    end
  end

  defp validate_deepseek_completion("length", _calls),
    do:
      {:error,
       Transport.error_event("Response exceeded token limit.", "ai.error.responseTokenLimit")}

  defp validate_deepseek_completion(fr, _calls) when fr not in ["stop", "tool_calls"],
    do:
      {:error,
       Transport.error_event("Response ended unexpectedly.", "ai.error.responseIncomplete")}

  defp validate_deepseek_completion("tool_calls", []),
    do:
      {:error,
       Transport.error_event(
         "Response indicated tool calls but returned none.",
         "ai.error.responseIncomplete"
       )}

  defp validate_deepseek_completion(_fr, calls) do
    results =
      Enum.reduce_while(calls, {:ok, []}, fn c, {:ok, acc} ->
        raw = if c.args == "", do: "{}", else: c.args

        case Jason.decode(raw) do
          {:ok, map} when is_map(map) ->
            {:cont, {:ok, [%{type: "tool_use", id: c.id, name: c.name, input: map} | acc]}}

          _ ->
            {:halt,
             {:error,
              Transport.error_event(
                "Malformed tool call arguments.",
                "ai.error.responseIncomplete"
              )}}
        end
      end)

    case results do
      {:ok, list} -> {:ok, Enum.reverse(list)}
      err -> err
    end
  end

  # --- Chat Completions Non-Streaming JSON Parsing ---

  defp parse_cc_json(provider, raw_body, params, req_id, trace_id, default_model, endpoint) do
    with {:ok, response} <- decode_json(raw_body),
         true <- is_map(response) do
      cond do
        Transport.check_identity(response, params, req_id) == :foreign_reply ->
          {:ok, [Transport.api_error_event()]}

        response["error"] != nil ->
          {:ok, [Transport.classify_stream_error(response["error"])]}

        true ->
          choice = List.first(response["choices"] || []) || %{}
          msg = choice["message"] || %{}
          fr = choice["finish_reason"]

          events =
            []
            |> then(fn evs ->
              r = msg["reasoning_content"] || msg["reasoning"]
              if is_binary(r) and r != "", do: [%{type: "thinking", content: r} | evs], else: evs
            end)
            |> then(fn evs ->
              t = msg["content"]
              if is_binary(t) and t != "", do: [%{type: "text", content: t} | evs], else: evs
            end)

          calls =
            for tc <- msg["tool_calls"] || [] do
              f = tc["function"] || %{}
              %{id: tc["id"], name: f["name"] || "", args: f["arguments"] || "{}"}
            end

          ws =
            if provider == "zhipu" and is_list(response["web_search"]) and
                 response["web_search"] != [],
               do: 1,
               else: 0

          usage = extract_cc_usage(provider, response["usage"] || %{}, ws)

          if provider == "deepseek" and fr != nil do
            case validate_deepseek_completion(fr, calls) do
              {:error, ev} ->
                {:ok, Enum.reverse([ev | events])}

              {:ok, tool_evs} ->
                meta =
                  Transport.build_provider_meta(
                    req_id,
                    response["id"],
                    trace_id,
                    response["model"] || default_model,
                    endpoint
                  )

                {:ok, Enum.reverse(events) ++ tool_evs ++ [AI.done(usage, meta)]}
            end
          else
            tool_evs =
              Enum.map(calls, fn c ->
                input =
                  case Jason.decode(if(c.args == "", do: "{}", else: c.args)) do
                    {:ok, map} when is_map(map) -> map
                    _ -> %{}
                  end

                %{type: "tool_use", id: c.id, name: c.name, input: input}
              end)

            meta =
              Transport.build_provider_meta(
                req_id,
                response["id"],
                trace_id,
                response["model"] || default_model,
                endpoint
              )

            {:ok, Enum.reverse(events) ++ tool_evs ++ [AI.done(usage, meta)]}
          end
      end
    else
      _ -> {:error, :provider}
    end
  end

  defp extract_cc_usage(provider, u, counted_ws) do
    base =
      Transport.normalize_openai_usage(u,
        prefer_cache_miss: provider == "deepseek",
        completion_excludes_reasoning: provider == "xai",
        subtract_cache_write: provider == "alibaba",
        always_include_cache_read: provider == "local"
      )

    ws =
      case provider do
        "deepseek" ->
          get_in(u, ["server_tool_use", "tool_search"]) || u["tool_search"] || counted_ws

        "xai" ->
          u["num_server_side_tools_used"] || counted_ws

        "zhipu" ->
          counted_ws

        _ ->
          counted_ws
      end

    attach_ws(base, ws)
  end

  defp attach_ws(usage, ws) when is_integer(ws) and ws > 0,
    do: Map.put(usage, :webSearchRequests, ws)

  defp attach_ws(usage, _), do: usage

  defp decode_json(b) when is_map(b), do: {:ok, b}
  defp decode_json(b) when is_binary(b), do: Jason.decode(b)
  defp decode_json(_), do: {:error, :invalid}
end

defmodule Molecule.AI.OpenAI do
  @moduledoc "OpenAI AI provider (defaults to Responses API on api.openai.com, Chat Completions on custom endpoints)."
  @behaviour Molecule.AI
  @impl true
  def chat(opts, params) do
    Molecule.AI.Compatible.chat(
      Keyword.merge([provider: "openai", default_responses: true], opts),
      params
    )
  end
end

defmodule Molecule.AI.Local do
  @moduledoc "Local OpenAI-compatible AI provider (Ollama, vLLM, LM Studio)."
  @behaviour Molecule.AI
  @impl true
  def chat(opts, params),
    do: Molecule.AI.Compatible.chat(Keyword.put(opts, :provider, "local"), params)
end

defmodule Molecule.AI.MiniMax do
  @moduledoc "MiniMax AI provider with model-line thinking routing and official Responses web search."
  @behaviour Molecule.AI
  defdelegate model_line(model), to: Molecule.AI.Compatible, as: :minimax_model_line
  @impl true
  def chat(opts, params),
    do: Molecule.AI.Compatible.chat(Keyword.put(opts, :provider, "minimax"), params)
end

defmodule Molecule.AI.Alibaba do
  @moduledoc "Alibaba DashScope / Qwen AI provider."
  @behaviour Molecule.AI
  @impl true
  def chat(opts, params),
    do: Molecule.AI.Compatible.chat(Keyword.put(opts, :provider, "alibaba"), params)
end

defmodule Molecule.AI.DeepSeek do
  @moduledoc "DeepSeek AI provider with strict completion validation and vision token estimation."
  @behaviour Molecule.AI
  @impl true
  defdelegate estimate_image_input_tokens(opts, image),
    to: Molecule.AI.Compatible,
    as: :estimate_deepseek_image_tokens

  @impl true
  def chat(opts, params),
    do: Molecule.AI.Compatible.chat(Keyword.put(opts, :provider, "deepseek"), params)
end

defmodule Molecule.AI.Moonshot do
  @moduledoc "Moonshot / Kimi AI provider."
  @behaviour Molecule.AI
  @impl true
  def chat(opts, params),
    do: Molecule.AI.Compatible.chat(Keyword.put(opts, :provider, "moonshot"), params)
end

defmodule Molecule.AI.XAI do
  @moduledoc "xAI / Grok AI provider."
  @behaviour Molecule.AI
  @impl true
  def chat(opts, params),
    do: Molecule.AI.Compatible.chat(Keyword.put(opts, :provider, "xai"), params)
end

defmodule Molecule.AI.Zhipu do
  @moduledoc "Zhipu / GLM AI provider."
  @behaviour Molecule.AI
  @impl true
  def chat(opts, params),
    do: Molecule.AI.Compatible.chat(Keyword.put(opts, :provider, "zhipu"), params)
end
