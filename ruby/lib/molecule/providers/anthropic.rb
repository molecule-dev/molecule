# frozen_string_literal: true

require 'securerandom'
require_relative 'http'
require_relative 'chat_content'
require_relative 'ai/transport'
require_relative 'ai/messages'
require_relative 'ai/chat_vendors'
require_relative 'ai/anthropic_stream'

module Molecule
  module Providers
    # Request-body formatting helpers for Anthropic Messages API.
    module AnthropicRequest
      module_function

      def build(params, default_model:, default_max_tokens:)
        betas = []
        system_text, conversation = split_system(params[:messages], params[:system])
        body = initial_body(params, conversation, default_model, default_max_tokens)
        body[:cache_control] = params[:cacheControl] if params[:cacheControl]
        attach_system(body, system_text, params[:cacheControl])
        attach_thinking_and_speed(body, params, betas)
        attach_tools(body, params)
        body[:metadata] = { user_id: params[:endUserId] } if params[:endUserId]
        [body, betas]
      end

      def initial_body(params, conversation, default_model, default_max_tokens)
        (params[:extraBody] || {}).merge(
          model: params[:model] || default_model,
          max_tokens: params[:maxTokens] || params[:max_tokens] || default_max_tokens,
          messages: format_messages(conversation), stream: params[:stream] != false
        )
      end

      def split_system(messages, explicit)
        sys, rest = Array(messages).partition { |msg| msg[:role].to_s == 'system' }
        parts = [explicit, *sys.map { |msg| extract_text(msg[:content]) }].compact.reject(&:empty?)
        [parts.join("\n\n"), rest]
      end

      def extract_text(content)
        return content if content.is_a?(String)

        Array(content).filter_map { |blk| blk[:text] if blk[:type].to_s == 'text' }.join("\n")
      end

      def attach_system(body, text, cache)
        return if text.empty?

        body[:system] = cache ? [{ type: 'text', text:, cache_control: cache }] : text
      end

      def attach_thinking_and_speed(body, params, betas)
        if params[:thinking]
          apply_thinking(body, params[:thinking], betas)
        elsif !params[:temperature].nil?
          body[:temperature] = params[:temperature]
        end
        return unless params[:speed] == 'fast'

        body[:speed] = 'fast'
        betas << 'fast-mode-2026-02-01'
      end

      def apply_thinking(body, thinking, betas)
        if thinking[:effort]
          body[:thinking] = { type: 'adaptive' }
          body[:output_config] = { effort: thinking[:effort] }
        else
          body[:thinking] = { type: 'enabled', budget_tokens: thinking[:budgetTokens] || thinking[:budget_tokens] }
          betas << 'interleaved-thinking-2025-05-14'
        end
      end

      def attach_tools(body, params)
        tools = map_tools(params[:tools]) + Array(params[:serverTools])
        return if tools.empty?

        tools[-1] = tools[-1].merge(cache_control: params[:cacheControl]) if params[:cacheControl]
        body[:tools] = tools
        choice = params[:toolChoice]
        body[:tool_choice] = choice == 'required' ? { type: 'any' } : choice if choice && choice != 'auto'
      end

      def map_tools(tools)
        Array(tools).map do |tool|
          { name: tool[:name], description: tool[:description], input_schema: tool[:parameters] }
        end
      end

      def format_messages(messages)
        messages.map do |msg|
          msg[:content].is_a?(Array) ? msg.merge(content: msg[:content].map { |blk| format_block(blk) }) : msg
        end
      end

      def format_block(blk)
        type = blk[:type].to_s
        if %w[image document].include?(type)
          return { type:, source: { type: 'base64', media_type: blk[:mediaType], data: blk[:data] } }
        end
        return format_tool_block(blk, type) if %w[tool_use tool_result].include?(type)
        return unsupported_block(blk, type) if %w[audio video].include?(type)

        blk
      end

      def format_tool_block(blk, type)
        if type == 'tool_use'
          { type: 'tool_use', id: Ai::Messages.to_anthropic_tool_id(blk[:id]), name: blk[:name], input: blk[:input] }
        else
          { type: 'tool_result', tool_use_id: Ai::Messages.to_anthropic_tool_id(blk[:tool_use_id]),
            content: blk[:content] }
        end
      end

      def unsupported_block(blk, type)
        { type: 'text', text: "[#{type.capitalize} attachment (#{blk[:mediaType]}) — not supported by this provider]" }
      end
    end

    # Anthropic Messages API with streaming, adaptive thinking, fast mode, and tool-ID sanitization.
    class Anthropic
      DEFAULT_URL = 'https://api.anthropic.com'
      DEFAULT_MODEL = 'claude-opus-5-5'

      def initialize(http: nil, api_key: nil, model: nil, sleeper: ->(s) { sleep(s) }, **config)
        @http = http
        @config = config
        @sleeper = sleeper
        @api_key = resolve_key(api_key)
        @model = model || config[:defaultModel] || DEFAULT_MODEL
        @max_tokens = config[:maxTokens] || 4096
        @base_url = (config[:baseUrl] || ENV.fetch('ANTHROPIC_BASE_URL', DEFAULT_URL)).delete_suffix('/')
        custom = !(config[:baseUrl] || ENV.fetch('ANTHROPIC_BASE_URL', nil)).to_s.empty?
        Ai::KeyGuard.validate!('anthropic', @api_key, custom) unless @http
      end

      def name = 'anthropic'

      def chat(params = nil, **options)
        opts = params.is_a?(Hash) ? params.merge(options) : options
        return legacy_chat(opts) if @http

        Enumerator.new { |events| run_chat(opts, events) }
      end

      private

      def resolve_key(explicit)
        return explicit unless explicit.nil?
        return @config[:apiKey].to_s if @config.key?(:apiKey)

        ENV.fetch('ANTHROPIC_API_KEY', '')
      end

      def run_chat(params, events)
        request_id = params[:requestId] || SecureRandom.uuid
        meta = { requestId: request_id, endpoint: "#{@base_url}/v1/messages" }
        body, betas = AnthropicRequest.build(params, default_model: @model, default_max_tokens: @max_tokens)
        response = execute_request(body, betas, request_id, params[:model] || @model)
        return emit_http_error(response, events) unless (200..299).cover?(response[:status])

        emit_parsed(response, params[:stream] != false, meta, events)
      rescue StandardError
        events << { type: 'error', message: 'AI service error. Please try again.', errorKey: 'ai.error.apiError' }
      end

      def execute_request(body, betas, request_id, model)
        headers = { 'Content-Type' => 'application/json', 'anthropic-version' => '2023-06-01',
                    'X-Mol-Request-Id' => request_id }
        headers['x-api-key'] = @api_key unless @api_key.empty?
        headers['anthropic-beta'] = betas.join(',') if betas.any?
        Ai::Transport.post_with_retries(url: "#{@base_url}/v1/messages", body:, headers:,
                                        opts: { provider: 'anthropic', model:, retry_statuses: [429, 503, 529],
                                                sleeper: @sleeper, on_rate_limit: @config[:onRateLimit] })
      end

      def emit_http_error(response, events)
        detail = Ai::Transport.parse_error_detail(response[:data].to_s, response[:status])
        events << { type: 'error', message: Ai::Transport.http_error_message(response[:status], detail, 'anthropic'),
                    errorKey: 'ai.error.apiError' }
      end

      def emit_parsed(response, stream, meta, events)
        trace = Ai::Transport.header(response[:headers], 'request-id') ||
                Ai::Transport.header(response[:headers], 'x-request-id')
        meta[:traceId] = trace if trace
        parsed = stream ? Ai::AnthropicStream.parse_sse(response[:data].to_s, meta) : non_stream(response, meta)
        parsed.each { |evt| events << evt }
      end

      def non_stream(response, meta)
        Ai::AnthropicStream.parse_non_streaming(JSON.parse(response[:data].to_s), meta)
      end

      def legacy_chat(opts)
        Enumerator.new do |events|
          response = legacy_request(opts[:messages], opts)
          response.fetch('content').each { |part| Ai::AnthropicStream.emit_part(part, events) }
          usage = response.fetch('usage')
          events << { type: 'done', usage: { inputTokens: usage.fetch('input_tokens'),
                                             outputTokens: usage.fetch('output_tokens') } }
        rescue HTTP::ResponseError, JSON::ParserError
          events << { type: 'error', errorKey: 'ai.error.apiError',
                      message: Locales.load('ai-anthropic').fetch('en').fetch('ai.error.apiError') }
        end
      end

      def legacy_request(messages, opts)
        headers = { 'x-api-key' => @api_key, 'anthropic-version' => '2023-06-01' }
        response = @http.call(:post, "#{@base_url}/v1/messages", headers:, json: legacy_payload(messages, opts))
        JSON.parse(response.body)
      end

      def legacy_payload(messages, opts)
        sys, conv = messages.partition { |msg| msg.fetch(:role) == 'system' }
        prompt = [opts[:system], *sys.map { |item| item.fetch(:content) }].compact.join("\n\n")
        body = legacy_base_body(conv, opts)
        body[:system] = prompt unless prompt.empty?
        body.merge(legacy_extras(opts))
      end

      def legacy_base_body(conv, opts)
        { messages: ChatContent.encode(conv, native: true), model: opts.fetch(:model, @model),
          max_tokens: opts[:max_tokens] || opts[:maxTokens] || @max_tokens }
      end

      def legacy_extras(opts)
        extra = opts.slice(:tools, :thinking, :temperature, :cache_control)
        extra.delete(:temperature) if opts[:thinking]
        extra
      end
    end
  end
end
