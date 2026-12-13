# frozen_string_literal: true

require 'json'
require_relative 'transport'

module Molecule
  module Providers
    module Ai
      # Request builder for /v1/responses API calls.
      module ResponsesRequest
        module_function

        def build(params, model:, max_tokens:, style:)
          body = (params[:extraBody] || {}).merge(model:, input: format_input(params, style),
                                                  max_output_tokens: max_tokens, store: false,
                                                  stream: params[:stream] != false)
          apply_system_and_user(body, params, style)
          apply_reasoning(body, params, style)
          apply_tools(body, params, style)
          body[:include] = ['reasoning.encrypted_content'] if style[:include_encrypted]
          body
        end

        def apply_system_and_user(body, params, style)
          body[:instructions] = params[:system] if params[:system] && !style[:developer_system]
          body[style[:user_field] || :safety_identifier] = params[:endUserId] if params[:endUserId]
          attach_request_metadata(body, params, style)
        end

        def attach_request_metadata(body, params, style)
          return unless style[:echo_request_metadata] && params[:requestId]

          body[:metadata] = (body[:metadata] || {}).merge(mol_request_id: params[:requestId])
        end

        def apply_reasoning(body, params, style)
          thinking = params[:thinking]
          if thinking
            effort = thinking[:effort] || (thinking[:budgetTokens].to_i >= 8000 ? 'high' : 'low')
            body[:reasoning] = { effort: }
          elsif params[:temperature] && !style[:no_temperature]
            body[:temperature] = params[:temperature]
          end
        end

        def apply_tools(body, params, style)
          tools = format_tools(params[:tools], params[:serverTools])
          return if tools.empty?

          body[:tools] = tools
          return if style[:no_tool_choice]

          apply_tool_choice(body, params[:toolChoice])
        end

        def apply_tool_choice(body, choice)
          if choice == 'required'
            body[:tool_choice] = 'required'
          elsif choice.is_a?(Hash) && choice[:type] == 'tool'
            body[:tool_choice] = { type: 'function', name: choice[:name] }
          end
        end

        def format_tools(tools, server_tools)
          fn_tools = Array(tools).map do |tool|
            { type: 'function', name: tool[:name], description: tool[:description],
              parameters: tool[:parameters], strict: false }
          end
          fn_tools + Array(server_tools).map { |tool| tool.reject { |k, _| k.to_sym == :name } }
        end

        def format_input(params, style)
          items = []
          items << { role: 'developer', content: params[:system] } if params[:system] && style[:developer_system]
          Array(params[:messages]).each { |msg| append_input_items(items, msg, style) }
          items
        end

        def append_input_items(items, msg, style)
          role = msg[:role].to_s
          return items << { role:, content: msg[:content] } if msg[:content].is_a?(String)

          parts = []
          Array(msg[:content]).each { |blk| handle_input_block(items, parts, role, blk, style) }
          items << { role:, content: parts } if parts.any?
        end

        def handle_input_block(items, parts, role, blk, style)
          type = blk[:type].to_s
          return emit_tool_input(items, blk, style) if %w[tool_use tool_result].include?(type)

          emit_content_part(parts, role, blk, type)
        end

        def emit_tool_input(items, blk, style)
          if blk[:type].to_s == 'tool_use'
            replay_signature(items, blk[:signature], style[:sig_prefix])
            items << { type: 'function_call', call_id: blk[:id], name: blk[:name],
                       arguments: JSON.generate(blk[:input] || {}) }
          else
            raw = blk[:content]
            items << { type: 'function_call_output', call_id: blk[:tool_use_id],
                       output: raw.is_a?(String) ? raw : JSON.generate(raw) }
          end
        end

        def emit_content_part(parts, role, blk, type)
          if type == 'text'
            parts << { type: role == 'assistant' ? 'output_text' : 'input_text', text: blk[:text] }
          elsif type == 'image'
            parts << { type: 'input_image', image_url: "data:#{blk[:mediaType]};base64,#{blk[:data]}" }
          end
        end

        def replay_signature(items, signature, prefix)
          return unless prefix && signature.is_a?(String) && signature.start_with?(prefix)

          parsed = JSON.parse(signature.delete_prefix(prefix))
          items.concat(parsed) if parsed.is_a?(Array)
        rescue JSON::ParserError
          nil
        end
      end

      # Usage accounting for /v1/responses payloads.
      module ResponsesUsage
        module_function

        def build(data, web_calls)
          usage = data['usage'] || {}
          cached = usage.dig('input_tokens_details', 'cached_tokens').to_i
          written = usage.dig('input_tokens_details', 'cache_write_tokens').to_i
          out = { inputTokens: [0, usage['input_tokens'].to_i - cached - written].max,
                  outputTokens: usage['output_tokens'].to_i, cacheReadInputTokens: cached }
          add_extras(out, data, usage, written, web_calls)
        end

        def add_extras(out, data, usage, written, web_calls)
          reasoning = usage.dig('output_tokens_details', 'reasoning_tokens')
          searches = search_count(data, usage, web_calls)
          out[:cacheCreationInputTokens] = written if written.positive?
          out[:reasoningOutputTokens] = reasoning if reasoning.is_a?(Numeric)
          out[:webSearchRequests] = searches if searches.to_i.positive?
          out
        end

        def search_count(data, usage, web_calls)
          usage.dig('server_side_tool_usage_details', 'web_search_calls') ||
            data.dig('tool_usage', 'web_search', 'num_requests') ||
            usage.dig('x_tools', 'web_search', 'count') || web_calls
        end
      end

      # Shared /v1/responses response & SSE parser.
      module Responses
        INCOMPLETE_ERR = { type: 'error', message: 'AI service error. Please try again.',
                           errorKey: 'ai.error.apiError' }.freeze

        module_function

        def build_body(params, model:, max_tokens:, style:)
          ResponsesRequest.build(params, model:, max_tokens:, style:)
        end

        def parse_non_streaming(data, meta, _style = {})
          meta[:responseId] = data['id'] if data['id'].is_a?(String)
          meta[:model] = data['model'] if data['model'].is_a?(String)
          events = []
          web_calls = extract_output_items(data['output'], events)
          events << { type: 'done', usage: ResponsesUsage.build(data, web_calls), provider: meta }
          events
        end

        def extract_output_items(output, events)
          web_calls = 0
          Array(output).each do |item|
            case item['type']
            when 'message' then emit_output_message(item, events)
            when 'reasoning' then emit_reasoning_item(item, events)
            when 'function_call' then emit_fn_call(item, events)
            when 'web_search_call' then web_calls += 1
            end
          end
          web_calls
        end

        def emit_output_message(item, events)
          Array(item['content']).each do |part|
            events << { type: 'text', content: part['text'] } if part['text'].is_a?(String) && !part['text'].empty?
          end
        end

        def emit_reasoning_item(item, events)
          Array(item['summary'] || item['content']).each do |part|
            text = part['text']
            events << { type: 'thinking', content: text } if text.is_a?(String) && !text.empty?
          end
        end

        def emit_fn_call(item, events)
          raw = item['arguments'].to_s
          input = raw.empty? ? {} : JSON.parse(raw)
          events << { type: 'tool_use', id: item['call_id'] || item['id'], name: item['name'], input: }
        rescue JSON::ParserError
          events << { type: 'tool_use', id: item['call_id'] || item['id'], name: item['name'], input: {} }
        end

        def parse_sse(raw, meta, _style = {})
          state = { completed: false, usage: {}, web_calls: 0, aborted: false }
          events = []
          raw.to_s.split("\n").each { |line| break if process_sse_line(line, state, meta, events) == :stop }
          return events if state[:aborted]
          return events << INCOMPLETE_ERR unless state[:completed]

          events << { type: 'done', usage: ResponsesUsage.build({ 'usage' => state[:usage] }, state[:web_calls]),
                      provider: meta }
          events
        end

        def process_sse_line(line, state, meta, events)
          return unless line.start_with?('data:')

          payload = line.sub(/\Adata:\s?/, '').strip
          return if payload.empty? || payload == '[DONE]'

          handle_sse_event(JSON.parse(payload), state, meta, events)
        rescue JSON::ParserError
          nil
        end

        def handle_sse_event(evt, state, meta, events)
          return emit_delta_event(evt, events) if evt['type'].to_s.end_with?('.delta')

          handle_lifecycle_event(evt, state, meta, events)
        end

        def emit_delta_event(evt, events)
          delta = evt['delta']
          return unless delta.is_a?(String) && !delta.empty?

          kind = evt['type'] == 'response.output_text.delta' ? 'text' : 'thinking'
          events << { type: kind, content: delta }
          nil
        end

        def handle_lifecycle_event(evt, state, meta, events)
          case evt['type']
          when 'response.output_item.done' then handle_item_done(evt['item'], state, events)
          when 'response.completed', 'response.incomplete' then finish_response(evt['response'] || {}, state, meta)
          when 'error', 'response.failed' then return fail_stream(evt, state, events)
          end
          nil
        end

        def fail_stream(evt, state, events)
          state[:aborted] = true
          events << Transport.stream_error_event((evt['error'] || evt).to_s)
          :stop
        end

        def handle_item_done(item, state, events)
          return unless item.is_a?(Hash)

          state[:web_calls] += 1 if item['type'] == 'web_search_call'
          emit_fn_call(item, events) if item['type'] == 'function_call'
        end

        def finish_response(resp, state, meta)
          state[:completed] = true
          meta[:responseId] = resp['id'] if resp['id'].is_a?(String)
          meta[:model] = resp['model'] if resp['model'].is_a?(String)
          state[:usage] = resp['usage'] || {}
        end
      end
    end
  end
end
