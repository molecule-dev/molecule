# frozen_string_literal: true

require_relative 'errors'
require_relative 'helpers'

module Molecule
  module Providers
    module AiAgents
      # Synthesis and turn-request helpers for LlmRunSession.
      module LlmTurnSupport
        BUDGET_DEFAULT = 'Agent stopped: step budget exhausted before a final answer.'
        SYNTH_TOOL_DEFAULT = 'Agent step budget exhausted and the final synthesis turn requested another tool ' \
                             'instead of answering; no further tool calls are allowed.'
        SYNTH_REASON_DEFAULT = 'Agent step budget exhausted and the final synthesis turn returned only reasoning ' \
                               'text and no answer.'
        SYNTH_EMPTY_DEFAULT = 'Agent step budget exhausted and the final synthesis turn produced no answer.'
        PROVIDER_ERR_DEFAULT = 'AI provider error during agent run: {{message}}'

        private

        def finish_exhausted
          return run_final_synthesis if @input[:finalSynthesisOnBudgetExhaustion] == true

          fallback = I18n.t('ai-agents.stepBudgetExhausted', nil, default: BUDGET_DEFAULT)
          { output: @last_text.empty? ? fallback : @last_text, steps: @steps, usage: @usage }
        end

        def run_final_synthesis
          turn = model_turn(offer_tools: false,
                            trailing: [{ role: 'user', content: LlmHelpers.final_synthesis_instruction }])
          validate_synthesis_turn!(turn)
          { output: turn[:text], steps: @steps, usage: @usage }
        end

        def validate_synthesis_turn!(turn)
          unless turn[:tool_uses].empty?
            raise I18n.t('ai-agents.error.finalSynthesisToolRequest', nil, default: SYNTH_TOOL_DEFAULT)
          end
          return unless turn[:text].strip.empty?

          unless turn[:reasoning].to_s.strip.empty?
            raise I18n.t('ai-agents.error.finalSynthesisEmptyReasoningOnly', nil, default: SYNTH_REASON_DEFAULT)
          end

          raise I18n.t('ai-agents.error.finalSynthesisEmpty', nil, default: SYNTH_EMPTY_DEFAULT)
        end

        def model_turn(offer_tools:, trailing: [])
          params = build_chat_params(offer_tools, trailing)
          turn = StreamDrainer.new(@usage, @input[:onEvent]).drain(@provider.chat(params))
          return turn if turn[:error_message].nil?

          raise I18n.t('ai-agents.error.providerError', { message: turn[:error_message] },
                       default: PROVIDER_ERR_DEFAULT)
        end

        def build_chat_params(offer_tools, trailing)
          params = {
            messages: trailing.empty? ? @messages : @messages + trailing,
            system: @input[:system], model: @input[:model], maxTokens: @input[:maxTokens],
            temperature: @input[:temperature], stream: @input[:stream] != false,
            cacheControl: @input[:cacheControl], signal: @input[:signal]
          }
          params[:tools] = @input[:tools] if offer_tools
          params[:thinking] = @input[:thinking] unless @input[:thinking].nil?
          params
        end
      end

      # Executes one multi-turn LLM agent loop and tracks usage/steps across failures.
      class LlmRunSession
        include LlmTurnSupport

        ABORTED_DEFAULT = 'Agent run aborted before tool execution completed.'

        def initialize(provider:, input:, max_steps:, tool_limit:)
          @provider = provider
          @input = input
          @max_steps = max_steps
          @tool_limit = tool_limit
          @messages = initial_messages(input)
          @steps = []
          @usage = { inputTokens: 0, outputTokens: 0 }
          @last_text = ''
        end

        def execute
          run_steps || finish_exhausted
        rescue StandardError => e
          raise AgentRunError.new(e.message, @usage, @steps, cause: e)
        end

        private

        def initial_messages(input)
          return input[:messages].dup if input[:messages].is_a?(Array) && !input[:messages].empty?

          [{ role: 'user', content: input[:task] }]
        end

        def run_steps
          @max_steps.to_i.times do
            turn = model_turn(offer_tools: true)
            @last_text = turn[:text] unless turn[:text].empty?
            record_assistant_message(turn)
            return { output: turn[:text], steps: @steps, usage: @usage } if turn[:tool_uses].empty?

            run_tool_round(turn)
          end
          nil
        end

        def record_assistant_message(turn)
          blocks = []
          blocks << { type: 'text', text: turn[:text] } unless turn[:text].empty?
          turn[:tool_uses].each { |tu| blocks << { type: 'tool_use', id: tu[:id], name: tu[:name], input: tu[:input] } }
          msg = { role: 'assistant', content: blocks }
          msg[:reasoning] = turn[:reasoning] unless turn[:reasoning].nil?
          @messages << msg
        end

        def run_tool_round(turn)
          result_blocks = []
          tool_calls = turn[:tool_uses].map { |tu| execute_one_tool(tu, result_blocks) }
          @messages << { role: 'user', content: result_blocks }
          step = { toolCalls: tool_calls }
          step[:text] = turn[:text] unless turn[:text].empty?
          @steps << step
        end

        def execute_one_tool(tool_use, result_blocks)
          raise I18n.t('ai-agents.error.aborted', nil, default: ABORTED_DEFAULT) if LlmHelpers.aborted?(@input[:signal])

          result, is_error = invoke_tool(tool_use[:name], tool_use[:input])
          bounded = LlmHelpers.bound_tool_result(LlmHelpers.stringify_result(result), @tool_limit)
          result_blocks << { type: 'tool_result', tool_use_id: tool_use[:id], content: bounded }
          { id: tool_use[:id], name: tool_use[:name], input: tool_use[:input], result:, isError: is_error }
        end

        def invoke_tool(name, arg)
          tool = find_tool(name)
          return [%(Error: unknown tool "#{name}".), true] unless tool

          exec_fn = tool.is_a?(Hash) ? (tool[:execute] || tool['execute']) : tool.method(:execute)
          [exec_fn.call(arg), false]
        rescue StandardError => e
          ["Error: #{e.message}", true]
        end

        def find_tool(name)
          Array(@input[:tools]).find do |cand|
            cand_name = cand.is_a?(Hash) ? (cand[:name] || cand['name']) : cand.name
            cand_name == name
          end
        end
      end
    end
  end
end
