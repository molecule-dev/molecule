defmodule Molecule.AI do
  use Molecule.ProviderRegistry, "ai"

  def estimate_image_input_tokens({provider, opts}, image) do
    if Code.ensure_loaded?(provider) and
         function_exported?(provider, :estimate_image_input_tokens, 2) do
      case provider.estimate_image_input_tokens(opts, image) do
        %{known: true, upperBoundTokens: n} = v when is_number(n) and n >= 0 -> v
        %{"known" => true, "upperBoundTokens" => n} = v when is_number(n) and n >= 0 -> v
        _ -> %{known: false}
      end
    else
      %{known: false}
    end
  end

  def estimate_image_input_tokens(nil, _), do: %{known: false}

  def chat(params) do
    {provider, opts} = provider!()
    provider.chat(opts, params)
  end

  def chat(name, params) do
    {provider, opts} = Molecule.Bond.fetch!("ai", name)
    provider.chat(opts, params)
  end

  def events(fun) do
    Stream.flat_map([:start], fn _ ->
      case fun.() do
        {:ok, events} ->
          events

        {:error, %{type: "error"} = ev} ->
          [ev]

        {:error, _} ->
          [
            %{
              type: "error",
              message: Molecule.Locales.messages!("ai", "en")["ai.error.apiError"],
              errorKey: "ai.error.apiError"
            }
          ]
      end
    end)
  end

  def done(usage, provider \\ nil) do
    ev = %{
      type: "done",
      usage: normalize_done_usage(usage)
    }

    if is_map(provider) and map_size(provider) > 0, do: Map.put(ev, :provider, provider), else: ev
  end

  defp normalize_done_usage(%{inputTokens: _, outputTokens: _} = u), do: u

  defp normalize_done_usage(usage) when is_map(usage) do
    %{
      inputTokens: usage["input_tokens"] || usage["prompt_tokens"] || 0,
      outputTokens: usage["output_tokens"] || usage["completion_tokens"] || 0
    }
  end
end

defmodule Molecule.AI.Transport do
  @moduledoc false
  require Logger

  @max_retries 3
  @default_timeout 300_000
  @max_retry_after_ms 60_000
  @max_backoff_ms 30_000

  def get(map, key, default \\ nil) when is_map(map) do
    cond do
      Map.has_key?(map, key) ->
        Map.get(map, key)

      is_atom(key) and Map.has_key?(map, Atom.to_string(key)) ->
        Map.get(map, Atom.to_string(key))

      is_binary(key) ->
        try do
          atom = String.to_existing_atom(key)
          if Map.has_key?(map, atom), do: Map.get(map, atom), else: default
        rescue
          ArgumentError -> default
        end

      true ->
        default
    end
  end

  def request_id(params), do: get(params, :requestId) || Ecto.UUID.generate()

  def resolve_model(opts, params, default_model) do
    canonical = get(params, :model) || opts[:default_model] || default_model
    mapped = Map.get(opts[:model_map] || %{}, canonical, canonical)
    {canonical, mapped}
  end

  def hostname(url) do
    case URI.parse(url) do
      %URI{host: host} when is_binary(host) -> String.downcase(host)
      _ -> ""
    end
  end

  def strip_trailing_slash(url), do: String.trim_trailing(url, "/")

  def error_event(message, error_key \\ "ai.error.apiError") do
    %{type: "error", message: message, errorKey: error_key}
  end

  def api_error_event do
    error_event(Molecule.Locales.messages!("ai", "en")["ai.error.apiError"], "ai.error.apiError")
  end

  def parse_upstream_error(body) when is_map(body) do
    cond do
      is_map(body["error"]) ->
        err = body["error"]
        code = err["code"]

        %{
          type: err["type"],
          code:
            if(is_binary(code),
              do: code,
              else: if(is_integer(code), do: to_string(code), else: err["status"])
            ),
          status: err["status"],
          message: err["message"]
        }

      is_binary(body["error"]) ->
        %{type: nil, code: body["code"], status: nil, message: body["error"]}

      is_binary(body["message"]) ->
        %{type: body["type"], code: body["code"], status: nil, message: body["message"]}

      true ->
        %{type: nil, code: nil, status: nil, message: nil}
    end
  end

  def parse_upstream_error(body) when is_binary(body) do
    case Jason.decode(body) do
      {:ok, map} when is_map(map) -> parse_upstream_error(map)
      _ -> %{type: nil, code: nil, status: nil, message: String.slice(body, 0, 500)}
    end
  end

  def parse_upstream_error(_), do: %{type: nil, code: nil, status: nil, message: nil}

  def parse_retry_after(headers) do
    val = header(headers, "retry-after")

    case val && Integer.parse(String.trim(val)) do
      {secs, ""} when secs >= 0 -> {secs, min(secs * 1000, @max_retry_after_ms)}
      _ -> {nil, nil}
    end
  end

  def header(headers, name) when is_map(headers) do
    target = String.downcase(name)

    Enum.find_value(headers, fn {k, v} ->
      if String.downcase(to_string(k)) == target do
        case v do
          [first | _] -> to_string(first)
          other when is_binary(other) -> other
          _ -> nil
        end
      end
    end)
  end

  def header(headers, name) when is_list(headers) do
    target = String.downcase(name)

    Enum.find_value(headers, fn {k, v} ->
      if String.downcase(to_string(k)) == target, do: to_string(v)
    end)
  end

  def header(_, _), do: nil

  def extract_trace_id(headers, extra_headers \\ []) do
    Enum.find_value(["request-id", "x-request-id" | extra_headers], &header(headers, &1))
  end

  def post_with_retries(opts, params, req_cfg) do
    max_retries = opts[:max_retries] || @max_retries
    retry_statuses = req_cfg[:retry_statuses] || [429, 503]
    non_retryable? = req_cfg[:non_retryable?] || fn _status, _err -> false end
    skip_on_rate_limit_statuses = req_cfg[:skip_on_rate_limit_statuses] || []
    provider_name = req_cfg[:provider] || "ai"
    model = req_cfg[:model]
    base_delay_ms = Keyword.get(opts, :retry_base_delay_ms, 1000)

    do_post(
      opts,
      params,
      req_cfg,
      provider_name,
      model,
      max_retries,
      retry_statuses,
      non_retryable?,
      skip_on_rate_limit_statuses,
      base_delay_ms,
      0
    )
  end

  defp do_post(
         opts,
         params,
         req_cfg,
         provider_name,
         model,
         max_retries,
         retry_statuses,
         non_retryable?,
         skip_rl_statuses,
         base_delay_ms,
         attempt
       ) do
    timeout = opts[:timeout] || req_cfg[:timeout] || @default_timeout

    req_opts =
      [
        method: :post,
        url: req_cfg[:url],
        headers: req_cfg[:headers] || [],
        json: req_cfg[:body],
        receive_timeout: timeout,
        retry: false,
        redirect: false,
        decode_body: false
      ]
      |> then(fn r -> if opts[:plug], do: Keyword.put(r, :plug, opts[:plug]), else: r end)

    case Req.request(req_opts) do
      {:ok, %Req.Response{status: status, headers: headers, body: raw_body}}
      when status in 200..299 ->
        {:ok, status, headers, raw_body}

      {:ok, %Req.Response{status: status, headers: headers, body: raw_body}} ->
        upstream = parse_upstream_error(raw_body)

        raw_snippet =
          cond do
            is_binary(raw_body) -> String.slice(raw_body, 0, 500)
            is_map(raw_body) -> raw_body |> Jason.encode!() |> String.slice(0, 500)
            true -> ""
          end

        if is_function(get(params, :onProviderHttpError), 2) do
          get(params, :onProviderHttpError).(status, raw_snippet)
        end

        non_retry = non_retryable?.(status, upstream)
        can_retry = status in retry_statuses and not non_retry and attempt < max_retries

        if status in retry_statuses do
          {retry_after_secs, retry_after_ms} = parse_retry_after(headers)

          delay_ms =
            cond do
              not can_retry ->
                0

              retry_after_ms != nil ->
                retry_after_ms

              base_delay_ms == 0 ->
                0

              true ->
                min(base_delay_ms * trunc(:math.pow(2, attempt)), @max_backoff_ms) +
                  :rand.uniform(500) - 1
            end

          wait_info =
            %{
              provider: provider_name,
              model: model,
              status: status,
              attempt: attempt + 1,
              willRetry: can_retry,
              retryInMs: delay_ms
            }
            |> then(fn m ->
              if retry_after_secs != nil,
                do: Map.put(m, :retryAfterSeconds, retry_after_secs),
                else: m
            end)
            |> then(fn m ->
              if raw_snippet != "", do: Map.put(m, :upstreamError, raw_snippet), else: m
            end)

          if status not in skip_rl_statuses and is_function(opts[:on_rate_limit], 1) do
            opts[:on_rate_limit].(wait_info)
          end

          if is_function(get(params, :onProviderWait), 1) do
            get(params, :onProviderWait).(wait_info)
          end

          if can_retry do
            if delay_ms > 0, do: Process.sleep(delay_ms)

            do_post(
              opts,
              params,
              req_cfg,
              provider_name,
              model,
              max_retries,
              retry_statuses,
              non_retryable?,
              skip_rl_statuses,
              base_delay_ms,
              attempt + 1
            )
          else
            {:http_error, status, headers, upstream, non_retry}
          end
        else
          {:http_error, status, headers, upstream, non_retry}
        end

      {:error, _reason} ->
        {:transport_error, api_error_event()}
    end
  end

  def classify_http_error(status, upstream, non_retry, opts \\ []) do
    msg = upstream[:message] || ""

    context_regex =
      opts[:context_regex] || ~r/context.?length|too many tokens|maximum context|token limit/i

    auth_statuses = opts[:auth_statuses] || [401]
    custom_classifier = opts[:custom_classifier]

    custom_result =
      if is_function(custom_classifier, 3),
        do: custom_classifier.(status, upstream, non_retry),
        else: nil

    cond do
      custom_result != nil ->
        custom_result

      status == 429 and non_retry ->
        error_event(
          "AI service is unavailable right now. Please try again later.",
          "ai.error.quotaExceeded"
        )

      status == 429 ->
        error_event("Rate limit exceeded. Please try again shortly.", "ai.error.rateLimited")

      status in auth_statuses ->
        error_event("AI service configuration error.", "ai.error.authFailed")

      status == 400 and Regex.match?(context_regex, msg) ->
        error_event("Conversation is too long for this model.", "ai.error.contextLengthExceeded")

      status == 400 ->
        error_event("Invalid request to AI service.", "ai.error.invalidRequest")

      status in [502, 503, 529] ->
        error_event(
          "AI service is temporarily overloaded. Please try again.",
          "ai.error.overloaded"
        )

      true ->
        api_error_event()
    end
  end

  def classify_stream_error(err) when is_map(err) do
    type = to_string(err["type"] || err["code"] || "")
    msg = to_string(err["message"] || "")
    combined = String.downcase(type <> " " <> msg)

    cond do
      String.contains?(combined, "overloaded") or String.contains?(combined, "529") or
          String.contains?(combined, "503") ->
        error_event(
          "AI service is temporarily overloaded. Please try again.",
          "ai.error.overloaded"
        )

      String.contains?(combined, "rate_limit") or String.contains?(combined, "429") or
          String.contains?(combined, "quota") ->
        error_event("Rate limit exceeded. Please try again shortly.", "ai.error.rateLimited")

      true ->
        api_error_event()
    end
  end

  def classify_stream_error(_), do: api_error_event()

  @doc """
  Verifies that an upstream payload does not echo a foreign user or request ID.
  Returns `:ok` or `:foreign_reply`.
  """
  def check_identity(payload, params, req_id) when is_map(payload) do
    expected_user = get(params, :endUserId)
    echoed_user = payload["user"] || payload["safety_identifier"]

    echoed_req =
      payload["request_id"] || payload["requestId"] ||
        get_in(payload, ["metadata", "mol_request_id"])

    user_mismatch =
      is_binary(expected_user) and is_binary(echoed_user) and echoed_user != "" and
        echoed_user != expected_user

    req_mismatch =
      is_binary(req_id) and is_binary(echoed_req) and echoed_req != "" and echoed_req != req_id

    if user_mismatch or req_mismatch do
      Logger.error("AI cross-talk identity mismatch detected; aborting response.")
      :foreign_reply
    else
      :ok
    end
  end

  def check_identity(_, _, _), do: :ok

  @doc """
  Parses an SSE body into a list of `{event_name, data_string}` frames and `:keep_alive` markers.
  Handles both `data: ` and `data:` lines.
  """
  def parse_sse_frames(body) when is_binary(body) do
    body
    |> String.replace("\r\n", "\n")
    |> String.split("\n\n")
    |> Enum.reject(&(&1 == ""))
    |> Enum.map(&parse_sse_block/1)
  end

  defp parse_sse_block(block) do
    lines = String.split(block, "\n")

    {event_name, data_lines, has_comment} =
      Enum.reduce(lines, {nil, [], false}, fn line, {ev, data, comment} ->
        cond do
          String.starts_with?(line, ":") ->
            {ev, data, true}

          String.starts_with?(line, "event:") ->
            {String.trim(String.slice(line, 6..-1//1)), data, comment}

          String.starts_with?(line, "data:") ->
            payload =
              case String.slice(line, 5..-1//1) do
                <<" ", rest::binary>> -> rest
                rest -> rest
              end

            {ev, [payload | data], comment}

          true ->
            {ev, data, comment}
        end
      end)

    case Enum.reverse(data_lines) do
      [] ->
        if has_comment, do: :keep_alive, else: :empty

      parts ->
        {:frame, event_name, Enum.join(parts, "\n")}
    end
  end

  def sse_response?(headers, body) do
    ct = String.downcase(header(headers, "content-type") || "")

    String.contains?(ct, "text/event-stream") or
      (is_binary(body) and
         (String.starts_with?(String.trim_leading(body), "data:") or
            String.starts_with?(String.trim_leading(body), "event:") or
            String.starts_with?(String.trim_leading(body), ":")))
  end

  @doc """
  Formats Molecule messages for OpenAI Chat Completions-compatible APIs.
  """
  def format_openai_messages(params, opts \\ []) do
    system = get(params, :system)
    cache_control = Keyword.get(opts, :cache_control, false) and get(params, :cacheControl) != nil
    allow_images = Keyword.get(opts, :allow_images, true)
    always_reasoning_content = Keyword.get(opts, :always_reasoning_content, false)
    tool_turn_reasoning = Keyword.get(opts, :tool_turn_reasoning, false)

    sys_msgs =
      if is_binary(system) and system != "" do
        content =
          if cache_control do
            [%{"type" => "text", "text" => system, "cache_control" => %{"type" => "ephemeral"}}]
          else
            system
          end

        [%{"role" => "system", "content" => content}]
      else
        []
      end

    formatted =
      Enum.flat_map(get(params, :messages) || [], fn msg ->
        role = to_string(get(msg, :role))
        content = get(msg, :content)
        reasoning = get(msg, :reasoning)

        cond do
          is_binary(content) ->
            base = %{"role" => role, "content" => content}

            base =
              if role == "assistant" and (always_reasoning_content or is_binary(reasoning)) do
                Map.put(base, "reasoning_content", reasoning || "")
              else
                base
              end

            [base]

          is_list(content) ->
            format_openai_blocks(
              role,
              content,
              reasoning,
              allow_images,
              always_reasoning_content,
              tool_turn_reasoning
            )

          true ->
            [%{"role" => role, "content" => ""}]
        end
      end)

    sys_msgs ++ formatted
  end

  defp format_openai_blocks(
         "assistant",
         blocks,
         reasoning,
         allow_images,
         always_reasoning,
         tool_turn_reasoning
       ) do
    {tool_uses, others} = Enum.split_with(blocks, &(to_string(get(&1, :type)) == "tool_use"))

    non_tool_parts =
      Enum.map(others, &format_openai_part(&1, allow_images))
      |> Enum.reject(&is_nil/1)

    content_val =
      case non_tool_parts do
        [] -> if tool_uses != [], do: nil, else: ""
        [%{"type" => "text", "text" => t}] -> t
        parts -> parts
      end

    msg = %{"role" => "assistant", "content" => content_val}

    msg =
      if tool_uses != [] do
        calls =
          Enum.map(tool_uses, fn b ->
            input = get(b, :input) || %{}
            args = if is_binary(input), do: input, else: Jason.encode!(input)

            %{
              "id" => get(b, :id),
              "type" => "function",
              "function" => %{"name" => get(b, :name), "arguments" => args}
            }
          end)

        Map.put(msg, "tool_calls", calls)
      else
        msg
      end

    msg =
      if always_reasoning or is_binary(reasoning) or (tool_turn_reasoning and tool_uses != []) do
        Map.put(msg, "reasoning_content", reasoning || "")
      else
        msg
      end

    [msg]
  end

  defp format_openai_blocks(role, blocks, _reasoning, allow_images, _ar, _tr) do
    {tool_results, others} =
      Enum.split_with(blocks, &(to_string(get(&1, :type)) == "tool_result"))

    tool_msgs =
      Enum.map(tool_results, fn b ->
        raw = get(b, :content)
        text = if is_binary(raw), do: raw, else: Jason.encode!(raw)

        %{
          "role" => "tool",
          "tool_call_id" => get(b, :tool_use_id),
          "content" => text
        }
      end)

    non_tool_parts =
      Enum.map(others, &format_openai_part(&1, allow_images))
      |> Enum.reject(&is_nil/1)

    trailing =
      case non_tool_parts do
        [] -> []
        [%{"type" => "text", "text" => t}] -> [%{"role" => role, "content" => t}]
        parts -> [%{"role" => role, "content" => parts}]
      end

    tool_msgs ++ trailing
  end

  defp format_openai_part(block, allow_images) do
    case to_string(get(block, :type)) do
      "text" ->
        %{"type" => "text", "text" => get(block, :text) || ""}

      "image" ->
        mt = get(block, :mediaType) || "image/png"

        if allow_images do
          data = get(block, :data) || ""
          %{"type" => "image_url", "image_url" => %{"url" => "data:#{mt};base64,#{data}"}}
        else
          %{
            "type" => "text",
            "text" => "[Image attachment (#{mt}) — not supported by this provider]"
          }
        end

      "document" ->
        mt = get(block, :mediaType) || "application/octet-stream"

        %{
          "type" => "text",
          "text" => "[Document attachment (#{mt}) — not supported by this provider]"
        }

      "audio" ->
        mt = get(block, :mediaType) || "audio/mpeg"

        %{
          "type" => "text",
          "text" => "[Audio attachment (#{mt}) — not supported by this provider]"
        }

      "video" ->
        mt = get(block, :mediaType) || "video/mp4"

        %{
          "type" => "text",
          "text" => "[Video attachment (#{mt}) — not supported by this provider]"
        }

      _ ->
        nil
    end
  end

  def format_openai_tools(tools) when is_list(tools) and tools != [] do
    Enum.map(tools, fn t ->
      %{
        "type" => "function",
        "function" => %{
          "name" => get(t, :name),
          "description" => get(t, :description) || "",
          "parameters" => get(t, :parameters) || %{"type" => "object", "properties" => %{}}
        }
      }
    end)
  end

  def format_openai_tools(_), do: []

  def format_openai_tool_choice(nil), do: nil
  def format_openai_tool_choice("auto"), do: "auto"
  def format_openai_tool_choice("required"), do: "required"

  def format_openai_tool_choice(tc) when is_map(tc) do
    case to_string(get(tc, :type)) do
      "tool" -> %{"type" => "function", "function" => %{"name" => get(tc, :name)}}
      "auto" -> "auto"
      "required" -> "required"
      _ -> nil
    end
  end

  def format_openai_tool_choice(_), do: nil

  def normalize_openai_usage(usage, opts \\ []) when is_map(usage) do
    prompt = usage["prompt_tokens"] || usage["input_tokens"] || 0
    completion = usage["completion_tokens"] || usage["output_tokens"] || 0
    prompt_details = usage["prompt_tokens_details"] || usage["input_tokens_details"] || %{}
    comp_details = usage["completion_tokens_details"] || usage["output_tokens_details"] || %{}

    cached =
      usage["prompt_cache_hit_tokens"] ||
        prompt_details["cached_tokens"] ||
        0

    subtract_write? = Keyword.get(opts, :subtract_cache_write, true)

    cache_write =
      if subtract_write? do
        prompt_details["cache_creation_input_tokens"] ||
          prompt_details["cache_write_tokens"] ||
          0
      else
        0
      end

    reasoning = comp_details["reasoning_tokens"]

    input_tokens =
      if Keyword.get(opts, :prefer_cache_miss, false) and
           is_integer(usage["prompt_cache_miss_tokens"]) do
        usage["prompt_cache_miss_tokens"]
      else
        max(0, prompt - cached - cache_write)
      end

    {output_tokens, metered_output} =
      if Keyword.get(opts, :completion_excludes_reasoning, false) and is_integer(reasoning) and
           reasoning > 0 do
        {completion + reasoning, completion}
      else
        {completion, nil}
      end

    always_cache_read? = Keyword.get(opts, :always_include_cache_read, false)

    %{inputTokens: input_tokens, outputTokens: output_tokens}
    |> maybe_put(
      :reasoningOutputTokens,
      if(is_integer(reasoning) and reasoning > 0, do: reasoning)
    )
    |> maybe_put(:meteredOutputTokens, metered_output)
    |> maybe_put(
      :cacheReadInputTokens,
      if(always_cache_read? or (is_integer(cached) and cached > 0), do: cached)
    )
    |> maybe_put(
      :cacheCreationInputTokens,
      if(is_integer(cache_write) and cache_write > 0, do: cache_write)
    )
  end

  def maybe_put(map, _key, nil), do: map
  def maybe_put(map, key, val), do: Map.put(map, key, val)

  def build_provider_meta(req_id, resp_id, trace_id, model, endpoint) do
    %{requestId: req_id}
    |> maybe_put(:responseId, resp_id)
    |> maybe_put(:traceId, trace_id)
    |> maybe_put(:model, model)
    |> maybe_put(:endpoint, endpoint)
  end
end
