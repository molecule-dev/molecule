# frozen_string_literal: true

require 'json'

module Molecule
  module Providers
    module AgentRuntime
      # JSONL event stream parser for `pi --mode json` stdout.
      module PiEvents
        module_function

        def split_jsonl_records(text)
          text.to_s.split("\n", -1).each_with_object([]) do |raw, out|
            record = raw.end_with?("\r") ? raw[0...-1] : raw
            out << record unless record.strip.empty?
          end
        end

        def summarize_pi_events(stdout)
          summary = initial_summary
          split_jsonl_records(stdout).each_with_index { |record, index| process_record(summary, record, index) }
          summary.compact
        end

        def initial_summary
          { sawSessionHeader: false, settled: false, lastText: '', answeredBy: [], lines: [], unparsed: 0 }
        end

        def process_record(summary, record, index)
          event = JSON.parse(record, symbolize_names: true)
          return unless event.is_a?(Hash)

          dispatch_event(summary, event, index)
        rescue JSON::ParserError
          summary[:unparsed] += 1
        end

        def dispatch_event(summary, event, index)
          case event[:type]
          when 'session' then summary[:sawSessionHeader] = true if index.zero?
          when 'agent_settled' then summary[:settled] = true
          when 'message_end' then apply_message_end(summary, event[:message])
          when 'tool_execution_start' then apply_tool_start(summary, event)
          when 'tool_execution_end' then apply_tool_end(summary, event)
          else dispatch_meta_event(summary, event)
          end
        end

        def dispatch_meta_event(summary, event)
          case event[:type]
          when 'compaction_end' then apply_compaction(summary, event)
          when 'auto_retry_start' then apply_retry_start(summary, event)
          when 'auto_retry_end' then apply_retry_end(summary, event)
          end
        end

        def apply_message_end(summary, msg)
          return unless msg.is_a?(Hash) && msg[:role] == 'assistant'

          summary[:usage] = add_usage(summary[:usage], msg[:usage])
          record_assistant_fields(summary, msg)
          record_answered_by(summary, msg)
          return unless %w[error aborted].include?(msg[:stopReason])

          summary[:lines] << "[pi] assistant #{msg[:stopReason]}: #{msg[:errorMessage]}"
        end

        def record_assistant_fields(summary, msg)
          summary[:lastStopReason] = msg[:stopReason]
          summary[:lastErrorMessage] = msg[:errorMessage]
          summary[:lastText] = extract_text(msg[:content])
        end

        def extract_text(content)
          Array(content).select { |b| b.is_a?(Hash) && b[:type] == 'text' && b[:text].is_a?(String) }
                        .map { |b| b[:text] }.join("\n\n")
        end

        def record_answered_by(summary, msg)
          return unless msg[:provider] && !msg[:provider].empty? && msg[:model] && !msg[:model].empty?

          who = "#{msg[:provider]}/#{msg[:model]}"
          summary[:answeredBy] << who unless summary[:answeredBy].include?(who)
        end

        def apply_tool_start(summary, event)
          args = event[:args].is_a?(Hash) ? event[:args] : {}
          detail = tool_detail(args)
          summary[:lines] << "[pi] #{event[:toolName]} #{detail}".rstrip[0, 300]
        end

        def tool_detail(args)
          return args[:command] if args[:command].is_a?(String)
          return args[:path] if args[:path].is_a?(String)

          ''
        end

        def apply_tool_end(summary, event)
          summary[:lines] << "[pi] #{event[:toolName]} failed" if event[:isError] == true
        end

        def apply_compaction(summary, event)
          result = event[:result].is_a?(Hash) ? event[:result] : {}
          summary[:usage] = add_usage(summary[:usage], result[:usage])
          summary[:lines] << "[pi] context compacted (#{event[:reason]})"
        end

        def apply_retry_start(summary, event)
          summary[:lines] << "[pi] retry #{event[:attempt]}/#{event[:maxAttempts]}: #{event[:errorMessage]}"
        end

        def apply_retry_end(summary, event)
          if event[:success] == false
            summary[:retryFailure] = (event[:finalError] || 'retries exhausted').to_s
            summary[:lines] << "[pi] retries exhausted: #{summary[:retryFailure]}"
          else
            summary[:retryFailure] = nil
          end
        end

        def add_usage(total, block)
          return total unless block.is_a?(Hash)

          base = total || { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
          { input: :inputTokens, output: :outputTokens, cacheRead: :cacheReadTokens,
            cacheWrite: :cacheCreationTokens }.each { |src, dst| base[dst] = (base[dst] || 0) + (block[src] || 0) }
          base
        end
      end
    end
  end
end
