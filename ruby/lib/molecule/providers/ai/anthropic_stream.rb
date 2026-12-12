# frozen_string_literal: true

require 'json'
require_relative 'transport'

module Molecule
  module Providers
    module Ai
      # Usage formatting for Anthropic Messages API.
      module AnthropicUsage
        module_function

        def format_usage(usage, web_blocks = 0)
          out = { inputTokens: usage['input_tokens'].to_i, outputTokens: usage['output_tokens'].to_i }
          add_cache(out, usage)
          add_extra(out, usage, web_blocks)
          out
        end

        def add_cache(out, usage)
          read = usage['cache_read_input_tokens']
          write = usage['cache_creation_input_tokens']
          out[:cacheReadInputTokens] = read if read.is_a?(Numeric)
          out[:cacheCreationInputTokens] = write if write.is_a?(Numeric)
        end

        def add_extra(out, usage, web_blocks)
          thinking = usage.dig('output_tokens_details', 'thinking_tokens')
          out[:reasoningOutputTokens] = thinking if thinking.is_a?(Numeric)
          searches = usage.dig('server_tool_use', 'web_search_requests') || (web_blocks if web_blocks.positive?)
          out[:webSearchRequests] = searches if searches.to_i.positive?
          speed = usage['speed'] || usage['service_tier']
          out[:speed] = speed if %w[fast standard].include?(speed)
        end

        def parse_tool_json(raw)
          raw.empty? ? {} : JSON.parse(raw)
        rescue JSON::ParserError
          {}
        end
      end

      # Parses Anthropic Messages API non-streaming and SSE responses.
      module AnthropicStream
        HANDLERS = {
          'message_start' => :handle_start,
          'content_block_start' => :handle_block_start,
          'content_block_delta' => :handle_block_delta,
          'content_block_stop' => :handle_block_stop,
          'message_delta' => :handle_message_delta,
          'error' => :handle_error
        }.freeze

        module_function

        def parse_non_streaming(data, meta)
          meta[:responseId] = data['id'] if data['id'].is_a?(String)
          meta[:model] = data['model'] if data['model'].is_a?(String)
          events = []
          Array(data['content']).each { |part| emit_part(part, events) }
          events << { type: 'done', usage: AnthropicUsage.format_usage(data['usage'] || {}) }
          events
        end

        def emit_part(part, events)
          case part['type']
          when 'text', 'thinking'
            events << { type: part['type'], content: part.fetch(part['type']) }
          when 'tool_use'
            events << { type: 'tool_use', id: part.fetch('id'), name: part.fetch('name'), input: part.fetch('input') }
          end
        end

        def parse_sse(raw, meta)
          state = { usage: {}, tools: {}, aborted: false, web_search: 0 }
          events = []
          raw.to_s.split("\n").each { |line| break if process_line(line, state, meta, events) == :stop }
          return events if state[:aborted]

          usage = AnthropicUsage.format_usage(state[:usage], state[:web_search])
          events << { type: 'done', usage:, provider: meta }
        end

        def process_line(line, state, meta, events)
          return unless line.start_with?('data:')

          payload = line.sub(/\Adata:\s?/, '').strip
          return if payload.empty?

          evt = JSON.parse(payload)
          (handler = HANDLERS[evt['type']]) ? send(handler, evt, state, meta, events) : nil
        rescue JSON::ParserError
          nil
        end

        def handle_start(evt, state, meta, events)
          msg = evt['message'] || {}
          meta[:responseId] = msg['id'] if msg['id'].is_a?(String)
          meta[:model] = msg['model'] if msg['model'].is_a?(String)
          merge_usage(msg['usage'], state, events)
        end

        def merge_usage(usage, state, events)
          return unless usage.is_a?(Hash)

          state[:usage].merge!(usage)
          events << { type: 'usage', usage: AnthropicUsage.format_usage(state[:usage]) }
          nil
        end

        def handle_block_start(evt, state, _meta, events)
          blk = evt['content_block'] || {}
          return start_tool(evt['index'].to_i, blk, state, events) if blk['type'] == 'tool_use'

          state[:web_search] += 1 if blk['type'] == 'server_tool_use' && blk['name'] == 'web_search'
          nil
        end

        def start_tool(idx, blk, state, events)
          state[:tools][idx] = { id: blk['id'], name: blk['name'], args: +'' }
          events << { type: 'tool_use_start', id: blk['id'], name: blk['name'] }
          nil
        end

        def handle_block_delta(evt, state, _meta, events)
          delta = evt['delta'] || {}
          case delta['type']
          when 'text_delta' then events << { type: 'text', content: delta['text'] }
          when 'thinking_delta' then events << { type: 'thinking', content: delta['thinking'] }
          when 'input_json_delta' then append_tool(state[:tools][evt['index'].to_i], delta['partial_json'], events)
          end
          nil
        end

        def append_tool(tool, partial, events)
          return unless tool && partial.is_a?(String) && !partial.empty?

          tool[:args] << partial
          events << { type: 'tool_input_delta', id: tool[:id], chars: partial.length, text: partial }
        end

        def handle_block_stop(evt, state, _meta, events)
          tool = state[:tools].delete(evt['index'].to_i)
          return unless tool

          input = AnthropicUsage.parse_tool_json(tool[:args])
          events << { type: 'tool_use', id: tool[:id], name: tool[:name], input: }
          nil
        end

        def handle_message_delta(evt, state, _meta, events)
          return unless evt['usage'].is_a?(Hash)

          state[:usage].merge!(evt['usage'])
          events << { type: 'usage', usage: AnthropicUsage.format_usage(state[:usage], state[:web_search]) }
          nil
        end

        def handle_error(evt, state, _meta, events)
          err = evt['error'] || {}
          state[:aborted] = true
          events << Transport.stream_error_event("#{err['type']} #{err['message']}")
          :stop
        end
      end
    end
  end
end
