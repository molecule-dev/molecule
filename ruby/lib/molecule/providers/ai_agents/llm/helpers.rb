# frozen_string_literal: true

require 'json'
require_relative '../../../i18n'

module Molecule
  module Providers
    module AiAgents
      # Validation, serialization, usage aggregation, and stream draining for LLM agents.
      module LlmHelpers
        TRUNCATED_DEFAULT = "\n\n[Truncated: {{shown}} of {{total}} characters shown. The complete result is " \
                            'retained outside this conversation; call the tool again with a narrower range or ' \
                            'smaller scope to read the rest.]'
        SYNTHESIS_DEFAULT = 'The step budget is exhausted and no further tool calls are allowed. Do not request ' \
                            'more tools. Answer now, using only the evidence already gathered in this conversation, ' \
                            'and briefly state anything you had to leave unchecked.'
        NO_TASK_DEFAULT = 'AgentRunInput requires a `task` string or a non-empty `messages` array.'
        BOTH_DEFAULT = 'AgentRunInput accepts either `task` or `messages`, not both. Put the task in the ' \
                       '`messages` history (as the last user message) or drop one of the two.'
        BAD_LIMIT_DEFAULT = '`maxToolResultChars` must be a finite number of at least 1 character ' \
                            '(received {{value}}; fractional values are floored).'

        module_function

        def add_usage(total, delta)
          return unless delta.is_a?(Hash)

          d = delta.transform_keys(&:to_sym)
          total[:inputTokens] += d[:inputTokens] || 0
          total[:outputTokens] += d[:outputTokens] || 0
          add_cache_usage(total, d, :cacheCreationInputTokens)
          add_cache_usage(total, d, :cacheReadInputTokens)
        end

        def add_cache_usage(total, delta, key)
          return if delta[key].nil?

          total[key] = (total[key] || 0) + delta[key]
        end

        def stringify_result(result)
          return result if result.is_a?(String)

          JSON.generate(result)
        rescue StandardError
          result.to_s
        end

        def bound_tool_result(serialized, max_chars)
          return serialized if max_chars.nil?

          units = serialized.encode('UTF-16LE').unpack('v*')
          return serialized if units.length <= max_chars

          cut = (0xd800..0xdbff).cover?(units[max_chars - 1]) ? max_chars - 1 : max_chars
          prefix = units[0, cut].pack('v*').force_encoding('UTF-16LE').encode('UTF-8')
          note = I18n.t('ai-agents.toolResultTruncated', { shown: cut, total: units.length },
                        default: TRUNCATED_DEFAULT)
          prefix + note
        end

        def final_synthesis_instruction
          I18n.t('ai-agents.finalSynthesisInstruction', nil, default: SYNTHESIS_DEFAULT)
        end

        def validate_input!(input)
          has_task = !input[:task].to_s.empty?
          has_msgs = input[:messages].is_a?(Array) && !input[:messages].empty?
          raise I18n.t('ai-agents.error.noTaskOrMessages', nil, default: NO_TASK_DEFAULT) unless has_task || has_msgs
          raise I18n.t('ai-agents.error.bothTaskAndMessages', nil, default: BOTH_DEFAULT) if has_task && has_msgs

          [validate_tool_limit!(input), validate_max_steps!(input)]
        end

        def validate_tool_limit!(input)
          return nil unless input.key?(:maxToolResultChars) && !input[:maxToolResultChars].nil?

          raw = input[:maxToolResultChars]
          valid = raw.is_a?(Numeric) && raw.finite? && raw.floor >= 1
          return raw.floor if valid

          raise I18n.t('ai-agents.error.invalidMaxToolResultChars', { value: raw.to_s }, default: BAD_LIMIT_DEFAULT)
        end

        def validate_max_steps!(input)
          raw = input.key?(:maxSteps) && !input[:maxSteps].nil? ? input[:maxSteps] : 10
          raise TypeError, 'maxSteps must be finite' unless raw.is_a?(Numeric) && raw.finite?

          raw
        end

        def aborted?(signal)
          return false if signal.nil?
          return signal.aborted? if signal.respond_to?(:aborted?)
          return signal.aborted if signal.respond_to?(:aborted)

          false
        end
      end

      # Drains an AI chat event stream into text, reasoning, tool_uses, usage, and error.
      class StreamDrainer
        def initialize(usage, on_event)
          @usage = usage
          @on_event = on_event
          @state = { text: +'', reasoning: nil, tool_uses: [], error_message: nil }
          @saw_done = false
          @last_snapshot = nil
        end

        def drain(stream)
          stream.each do |event|
            apply_event(event.transform_keys(&:to_sym))
            @on_event&.call(event)
          end
          @state
        ensure
          LlmHelpers.add_usage(@usage, @last_snapshot) if !@saw_done && @last_snapshot
        end

        private

        def apply_event(evt)
          case evt[:type].to_s
          when 'text' then @state[:text] << evt[:content].to_s
          when 'thinking' then @state[:reasoning] = "#{@state[:reasoning]}#{evt[:content]}"
          when 'tool_use' then @state[:tool_uses] << evt.slice(:id, :name, :input)
          else apply_meta_event(evt)
          end
        end

        def apply_meta_event(evt)
          case evt[:type].to_s
          when 'usage' then @last_snapshot = evt[:usage]
          when 'error' then @state[:error_message] ||= evt[:message]
          when 'done' then finish_usage(evt[:usage])
          end
        end

        def finish_usage(delta)
          @saw_done = true
          LlmHelpers.add_usage(@usage, delta)
        end
      end
    end
  end
end
