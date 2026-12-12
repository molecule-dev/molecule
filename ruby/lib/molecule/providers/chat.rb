# frozen_string_literal: true

require_relative 'http'
require_relative 'chat_content'

module Molecule
  module Providers
    # Chat Completions transports keep each vendor's endpoint and credential separate.
    class Chat
      VENDORS = {
        'openai' => ['OPENAI', 'https://api.openai.com/v1', 'gpt-6-luna'],
        'deepseek' => ['DEEPSEEK', 'https://api.deepseek.com/v1', 'deepseek-flash'],
        'moonshot' => ['MOONSHOT', 'https://api.moonshot.ai/v1', 'kimi-k3.1-pro-highspeed'],
        'xai' => ['XAI', 'https://api.x.ai/v1', 'grok-4.7'],
        'minimax' => ['MINIMAX', 'https://api.minimax.io/v1', 'minimax-m4'],
        'zhipu' => ['ZHIPU', 'https://api.z.ai/api/paas/v4', 'glm-5.4'],
        'alibaba' => ['DASHSCOPE', 'https://dashscope-us.aliyuncs.com/compatible-mode/v1', 'qwen4-max']
      }.freeze

      def initialize(vendor, http: HTTP.new, api_key: nil)
        prefix, @url, @model = VENDORS.fetch(vendor)
        @api_key = api_key || ENV.fetch("#{prefix}_API_KEY")
        @http = http
      end

      def models
        response = @http.call(:get, "#{@url}/models", headers:)
        JSON.parse(response.body).fetch('data').map { |model| model.fetch('id') }
      end

      def chat(messages:, model: @model, **options)
        Enumerator.new do |events|
          conversation = options[:system] ? [{ role: 'system', content: options[:system] }, *messages] : messages
          options[:max_tokens] = options[:maxTokens] if options.key?(:maxTokens)
          payload = options.slice(:temperature, :tools, :max_tokens, :tool_choice)
          payload.merge!(model:, messages: ChatContent.encode(conversation))
          response = @http.call(:post, "#{@url}/chat/completions", headers:, json: payload)
          emit(events, JSON.parse(response.body))
        rescue HTTP::ResponseError, JSON::ParserError
          events << { type: 'error', errorKey: 'ai.error.apiError' }
        end
      end

      private

      def headers = { 'Authorization' => "Bearer #{@api_key}" }

      def emit(events, result)
        message = result.fetch('choices').first.fetch('message')
        events << { type: 'thinking', content: message['reasoning_content'] } if message['reasoning_content']
        events << { type: 'text', content: message['content'] } if message['content']
        message.fetch('tool_calls', []).each { |tool| events << tool_event(tool) }
        events << { type: 'done', usage: usage(result.fetch('usage', {})) }
      end

      def tool_event(tool)
        function = tool.fetch('function')
        { type: 'tool_use', id: tool.fetch('id'), name: function.fetch('name'),
          input: JSON.parse(function.fetch('arguments')) }
      end

      def usage(counts)
        { inputTokens: counts.fetch('prompt_tokens', 0), outputTokens: counts.fetch('completion_tokens', 0) }
      end
    end
  end
end
