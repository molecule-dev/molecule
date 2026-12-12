# frozen_string_literal: true

require 'json'

module Molecule
  module Providers
    module Ai
      # Tool-ID sanitization and OpenAI block conversion helpers.
      module MessageBlocks
        VALID_ANTHROPIC_ID = /\A[a-zA-Z0-9_-]+\z/
        ATTACHMENT_LABELS = { 'document' => 'Document', 'audio' => 'Audio', 'video' => 'Video' }.freeze

        module_function

        def to_anthropic_tool_id(id)
          str = id.to_s
          return str if VALID_ANTHROPIC_ID.match?(str)

          "#{str.gsub(/[^a-zA-Z0-9_-]/, '_')}_#{fnv1a(str)}"
        end

        def fnv1a(value)
          hash = 0x811c9dc5
          value.encode('UTF-16LE').unpack('v*').each { |unit| hash = ((hash ^ unit) * 0x01000193) & 0xffffffff }
          format('%08x', hash)
        end

        def partition_blocks(blocks, opts)
          buckets = { parts: [], calls: [], results: [] }
          Array(blocks).each { |blk| classify_block(blk, buckets, opts) }
          buckets.values_at(:parts, :calls, :results)
        end

        def classify_block(blk, buckets, opts)
          case blk[:type].to_s
          when 'tool_use' then buckets[:calls] << openai_tool_call(blk)
          when 'tool_result' then buckets[:results] << openai_tool_result(blk)
          else
            formatted = format_openai_block(blk, skip_images: opts[:skip_images])
            buckets[:parts] << formatted if formatted
          end
        end

        def openai_tool_call(blk)
          args = blk[:input].nil? ? '{}' : JSON.generate(blk[:input])
          { id: blk[:id], type: 'function', function: { name: blk[:name], arguments: args } }
        end

        def openai_tool_result(blk)
          raw = blk[:content]
          { role: 'tool', tool_call_id: blk[:tool_use_id], content: raw.is_a?(String) ? raw : JSON.generate(raw) }
        end

        def format_openai_block(blk, skip_images: false)
          return { type: 'text', text: blk[:text] } if blk[:type].to_s == 'text'
          return format_image_block(blk, skip_images) if blk[:type].to_s == 'image'

          label = ATTACHMENT_LABELS[blk[:type].to_s]
          text = label ? "[#{label} attachment (#{blk[:mediaType]}) — not supported by this provider]" : ''
          { type: 'text', text: }
        end

        def format_image_block(blk, skip_images)
          return nil if skip_images

          { type: 'image_url', image_url: { url: "data:#{blk[:mediaType]};base64,#{blk[:data]}" } }
        end
      end

      # Shared message and tool formatting for OpenAI-compatible wire payloads.
      module Messages
        module_function

        def to_anthropic_tool_id(id) = MessageBlocks.to_anthropic_tool_id(id)

        def format_openai_messages(messages, system_prompt = nil, **opts)
          out = []
          out << format_system_message(system_prompt, opts[:cache_control]) if system_prompt
          messages.each { |msg| append_openai_message(out, msg, opts) }
          out
        end

        def format_system_message(text, cache_control)
          return { role: 'system', content: text } unless cache_control

          { role: 'system', content: [{ type: 'text', text:, cache_control: { type: 'ephemeral' } }] }
        end

        def append_openai_message(out, msg, opts)
          role = msg[:role].to_s
          content = msg[:content]
          return out << { role: 'system', content: content.is_a?(String) ? content : '' } if role == 'system'
          return out << string_openai_msg(role, content, msg, opts) if content.is_a?(String)

          emit_structured_openai(out, role, content, msg, opts)
        end

        def string_openai_msg(role, content, msg, opts)
          row = { role:, content: }
          attach_reasoning(row, msg, opts) if role == 'assistant'
          row
        end

        def emit_structured_openai(out, role, blocks, msg, opts)
          parts, tool_calls, tool_results = MessageBlocks.partition_blocks(blocks, opts)
          return emit_tool_results(out, role, tool_results, parts) if tool_results.any?
          return emit_tool_calls(out, tool_calls, parts, msg, opts) if tool_calls.any?

          emit_plain_parts(out, role, parts, msg, opts)
        end

        def emit_tool_results(out, role, tool_results, parts)
          out.concat(tool_results)
          out << { role:, content: parts } if parts.any?
        end

        def emit_tool_calls(out, tool_calls, parts, msg, opts)
          row = { role: 'assistant', content: parts.any? ? parts : nil, tool_calls: }
          attach_reasoning(row, msg, opts, force_empty: opts[:force_tool_reasoning])
          out << row
        end

        def emit_plain_parts(out, role, parts, msg, opts)
          text_only = parts.size == 1 && parts[0][:type] == 'text'
          row = { role:, content: text_only ? parts[0][:text] : parts }
          attach_reasoning(row, msg, opts) if role == 'assistant'
          out << row
        end

        def attach_reasoning(row, msg, opts, force_empty: false)
          return unless opts[:replay_reasoning]

          val = msg[:reasoning] || msg[:_reasoning]
          row[:reasoning_content] = val.nil? ? '' : val if !val.nil? || force_empty || opts[:always_reasoning]
        end

        def format_openai_tools(tools)
          Array(tools).map do |tool|
            { type: 'function',
              function: { name: tool[:name], description: tool[:description], parameters: tool[:parameters] } }
          end
        end

        def format_openai_tool_choice(choice)
          return 'required' if choice == 'required'
          return unless choice.is_a?(Hash) && choice[:type] == 'tool'

          { type: 'function', function: { name: choice[:name] } }
        end
      end
    end
  end
end
