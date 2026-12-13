# frozen_string_literal: true

require 'json'
require_relative 'transport'

module Molecule
  module Providers
    module Ai
      # Usage accounting helpers for OpenAI-compatible streams and responses.
      module StreamUsage
        module_function

        def initial_state(opts)
          { input: 0, output: 0, cached: 0, cache_write: 0, reasoning: nil, web_search: 0,
            tools: {}, aborted: false, finish_reason: nil, end_user_id: opts[:end_user_id] }
        end

        def update(usage, state, opts)
          return unless usage.is_a?(Hash)

          read_prompt_tokens(usage, state, opts)
          read_output_tokens(usage, state)
        end

        def read_prompt_tokens(usage, state, opts)
          return read_deepseek_cache(usage, state) if deepseek_cache_present?(usage, opts)

          state[:input] = usage['prompt_tokens'] if usage['prompt_tokens'].is_a?(Numeric)
          details = usage['prompt_tokens_details'] || {}
          state[:cached] = details['cached_tokens'] if details['cached_tokens'].is_a?(Numeric)
          written = details['cache_creation_input_tokens'] || details['cache_write_tokens']
          state[:cache_write] = written if written.is_a?(Numeric)
        end

        def deepseek_cache_present?(usage, opts)
          opts[:deepseek_cache] &&
            (usage['prompt_cache_hit_tokens'].is_a?(Numeric) || usage['prompt_cache_miss_tokens'].is_a?(Numeric))
        end

        def read_deepseek_cache(usage, state)
          state[:cached] = usage['prompt_cache_hit_tokens'].to_i
          state[:input] = state[:cached] + usage['prompt_cache_miss_tokens'].to_i
        end

        def read_output_tokens(usage, state)
          state[:output] = usage['completion_tokens'] if usage['completion_tokens'].is_a?(Numeric)
          reasoning = usage.dig('completion_tokens_details', 'reasoning_tokens')
          state[:reasoning] = reasoning if reasoning.is_a?(Numeric)
          search = usage.dig('server_tool_use', 'tool_search') ||
                   usage['tool_search'] || usage['num_server_side_tools_used']
          state[:web_search] = search if search.is_a?(Numeric) && search.positive?
        end

        def finalize(state, opts)
          out = base_usage(state, opts)
          add_extras(out, state, opts)
        end

        def add_extras(out, state, opts)
          out[:cacheCreationInputTokens] = state[:cache_write] if state[:cache_write].positive?
          out[:webSearchRequests] = state[:web_search] if state[:web_search].positive?
          add_reasoning_extras(out, state, opts)
        end

        def add_reasoning_extras(out, state, opts)
          out[:reasoningOutputTokens] = state[:reasoning] unless state[:reasoning].nil?
          out[:meteredOutputTokens] = state[:output] if opts[:xai_completion] && state[:reasoning].to_i.positive?
          out
        end

        def base_usage(state, opts)
          cached = state[:cached]
          input = [0, state[:input] - cached - state[:cache_write]].max
          output = opts[:xai_completion] ? state[:output] + state[:reasoning].to_i : state[:output]
          out = { inputTokens: input, outputTokens: output }
          out[:cacheReadInputTokens] = cached unless opts[:omit_zero_cache] && cached.zero?
          out
        end
      end

      # Accumulates streamed OpenAI-compatible tool-call deltas.
      module StreamTools
        module_function

        def parse_tool_call(call, strict: false)
          fn = call['function'] || {}
          { type: 'tool_use', id: call['id'].to_s, name: fn['name'].to_s,
            input: parse_tool_args(fn['arguments'], strict:) }
        end

        def parse_tool_args(raw, strict: false)
          return {} if raw.nil? || raw.empty?

          parsed = JSON.parse(raw)
          raise JSON::ParserError, 'tool arguments must be an object' if strict && !parsed.is_a?(Hash)

          parsed
        rescue JSON::ParserError
          raise if strict

          {}
        end

        def accumulate(calls, state, events)
          Array(calls).each do |call|
            entry = tool_entry(state, call)
            fn = call['function'] || {}
            entry[:name] = fn['name'].to_s unless fn['name'].to_s.empty?
            emit_start(entry, events)
            emit_delta(entry, fn['arguments'], events)
          end
        end

        def tool_entry(state, call)
          entry = state[:tools][call['index'].to_i] ||= { id: '', name: '', args: +'', started: false }
          entry[:id] = call['id'].to_s unless call['id'].to_s.empty?
          entry
        end

        def emit_start(entry, events)
          return if entry[:started] || entry[:id].empty? || entry[:name].empty?

          entry[:started] = true
          events << { type: 'tool_use_start', id: entry[:id], name: entry[:name] }
        end

        def emit_delta(entry, chunk, events)
          return unless chunk.is_a?(String) && !chunk.empty?

          entry[:args] << chunk
          events << { type: 'tool_input_delta', id: entry[:id], chars: chunk.length, text: chunk }
        end

        def flush(state, events)
          state[:tools].each_value do |tool|
            events << { type: 'tool_use', id: tool[:id], name: tool[:name], input: parse_tool_args(tool[:args]) }
          end
          state[:tools].clear
        end
      end

      # Parses OpenAI-compatible non-streaming JSON and SSE streams into ChatEvent sequences.
      module StreamParser
        module_function

        def parse_tool_call(call, strict: false) = StreamTools.parse_tool_call(call, strict:)

        def parse_non_streaming(data, meta, opts = {})
          record_meta(data, meta)
          events = []
          emit_message_events(events, data.dig('choices', 0, 'message') || {}, opts)
          done = { type: 'done', usage: build_usage(data, opts) }
          done[:provider] = meta if opts[:nonstream_provider]
          events << done
        end

        def emit_message_events(events, message, opts)
          emit_text_pair(events, message['reasoning_content'] || message['reasoning'], message['content'])
          strict = opts[:strict_tools]
          Array(message['tool_calls']).each { |call| events << StreamTools.parse_tool_call(call, strict:) }
        end

        def emit_text_pair(events, thinking, content)
          events << { type: 'thinking', content: thinking } if thinking.is_a?(String) && !thinking.empty?
          events << { type: 'text', content: } if content.is_a?(String) && !content.empty?
        end

        def parse_sse(raw, meta, opts = {})
          state = StreamUsage.initial_state(opts)
          events = []
          raw.to_s.split("\n").each { |line| break if process_sse_line(line, state, meta, events, opts) == :stop }
          return events if state[:aborted]
          return premature_end(events) if opts[:require_finish] && state[:finish_reason].nil? && state[:tools].any?

          StreamTools.flush(state, events)
          events << { type: 'done', usage: StreamUsage.finalize(state, opts), provider: meta }
        end

        def premature_end(events)
          events << { type: 'error', message: 'AI response ended before completion. Please try again.',
                      errorKey: 'ai.error.apiError' }
        end

        def process_sse_line(line, state, meta, events, opts)
          return unless line.start_with?('data:')

          payload = line.sub(/\Adata:\s?/, '').strip
          return if payload.empty? || payload == '[DONE]'

          handle_chunk(JSON.parse(payload), state, meta, events, opts)
        rescue JSON::ParserError
          nil
        end

        def handle_chunk(chunk, state, meta, events, opts)
          record_meta(chunk, meta)
          return abort_stream(events, state) if identity_mismatch?(chunk, meta, state[:end_user_id])
          return emit_stream_error(chunk['error'], events, state) if chunk['error']

          state[:web_search] = 1 if chunk['web_search'].is_a?(Array) && chunk['web_search'].any?
          emit_choices(chunk['choices'], state, events)
          StreamUsage.update(chunk['usage'], state, opts)
          nil
        end

        def identity_mismatch?(chunk, meta, end_user_id)
          echoed_user = chunk['user']
          echoed_req = chunk['request_id'] || chunk['requestId']
          wrong_user = echoed_user.is_a?(String) && end_user_id && echoed_user != end_user_id
          wrong_req = echoed_req.is_a?(String) && meta[:requestId] && echoed_req != meta[:requestId]
          wrong_user || wrong_req
        end

        def abort_stream(events, state)
          state[:aborted] = true
          events << { type: 'error', message: 'AI service error. Please try again.', errorKey: 'ai.error.apiError' }
          :stop
        end

        def emit_stream_error(err, events, state)
          state[:aborted] = true
          detail = err.is_a?(Hash) ? "#{err['code'] || err['type']} #{err['message']}" : err.to_s
          events << Transport.stream_error_event(detail)
          :stop
        end

        def emit_choices(choices, state, events)
          Array(choices).each do |choice|
            state[:finish_reason] = choice['finish_reason'] if choice['finish_reason']
            delta = choice['delta'] || {}
            emit_text_pair(events, delta['reasoning_content'] || delta['reasoning'], delta['content'])
            StreamTools.accumulate(delta['tool_calls'], state, events)
          end
        end

        def record_meta(data, meta)
          meta[:responseId] = data['id'] if data['id'].is_a?(String) && !data['id'].empty?
          meta[:model] = data['model'] if data['model'].is_a?(String) && !data['model'].empty?
        end

        def build_usage(data, opts)
          state = StreamUsage.initial_state(opts)
          state[:web_search] = 1 if data['web_search'].is_a?(Array) && data['web_search'].any?
          StreamUsage.update(data['usage'], state, opts)
          StreamUsage.finalize(state, opts)
        end
      end
    end
  end
end
