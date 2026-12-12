# frozen_string_literal: true

require_relative 'http'
require_relative 'chat_content'

module Molecule
  module Providers
    # Anthropic Messages API with the common chat event interface.
    class Anthropic
      def initialize(http: HTTP.new, api_key: ENV.fetch('ANTHROPIC_API_KEY'), model: 'claude-opus-5-5')
        @http = http
        @api_key = api_key
        @model = model
      end

      def chat(messages:, **options)
        Enumerator.new do |events|
          response = request(messages, options)
          response.fetch('content').each { |part| emit(events, part) }
          events << { type: 'done', usage: usage(response.fetch('usage')) }
        rescue HTTP::ResponseError, JSON::ParserError
          events << { type: 'error', errorKey: 'ai.error.apiError',
                      message: Locales.load('ai-anthropic').fetch('en').fetch('ai.error.apiError') }
        end
      end

      private

      def request(messages, options)
        headers = { 'x-api-key' => @api_key, 'anthropic-version' => '2023-06-01' }
        endpoint = ENV.fetch('ANTHROPIC_BASE_URL', 'https://api.anthropic.com').delete_suffix('/')
        response = @http.call(:post, "#{endpoint}/v1/messages", headers:, json: payload(messages, options))
        JSON.parse(response.body)
      end

      def payload(messages, options)
        system, conversation = messages.partition { |message| message.fetch(:role) == 'system' }
        prompt = [options[:system], *system.map { |item| item.fetch(:content) }].compact.join("\n\n")
        body = { messages: ChatContent.encode(conversation, native: true), model: options.fetch(:model, @model),
                 max_tokens: token_limit(options) }
        body[:system] = prompt unless prompt.empty?
        body.merge(parameters(options))
      end

      def token_limit(options) = options.fetch(:max_tokens, options.fetch(:maxTokens, 4096))

      def parameters(options)
        values = options.slice(:tools, :thinking, :temperature, :cache_control)
        values.delete(:temperature) if options[:thinking]
        values
      end

      def emit(events, part)
        case part.fetch('type')
        when 'text', 'thinking'
          events << { type: part['type'], content: part.fetch(part['type']) }
        when 'tool_use'
          events << { type: 'tool_use', id: part.fetch('id'), name: part.fetch('name'), input: part.fetch('input') }
        end
      end

      def usage(values)
        { inputTokens: values.fetch('input_tokens'), outputTokens: values.fetch('output_tokens') }
      end
    end
  end
end
