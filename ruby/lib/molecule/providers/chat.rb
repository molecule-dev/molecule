# frozen_string_literal: true

require 'securerandom'
require_relative 'http'
require_relative 'chat_content'
require_relative 'ai/transport'
require_relative 'ai/stream_parser'
require_relative 'ai/responses'
require_relative 'ai/chat_vendors'

module Molecule
  module Providers
    # Legacy injected-HTTP transport helpers preserved for unit tests.
    module LegacyChat
      private

      def legacy_chat(opts)
        Enumerator.new do |events|
          response = @http.call(:post, "#{legacy_url}/chat/completions",
                                headers: auth_headers, json: legacy_payload(opts))
          emit_legacy(events, JSON.parse(response.body))
        rescue HTTP::ResponseError, JSON::ParserError
          events << { type: 'error', errorKey: 'ai.error.apiError' }
        end
      end

      def legacy_payload(opts)
        conv = opts[:system] ? [{ role: 'system', content: opts[:system] }, *opts[:messages]] : opts[:messages]
        payload = opts.slice(:temperature, :tools, :max_tokens, :tool_choice)
        payload[:max_tokens] = opts[:maxTokens] if opts.key?(:maxTokens)
        payload.merge(model: opts.fetch(:model, @model), messages: ChatContent.encode(conv))
      end

      def emit_legacy(events, result)
        message = result.fetch('choices').first.fetch('message')
        Ai::StreamParser.emit_message_events(events, message, {})
        counts = result.fetch('usage', {})
        events << { type: 'done', usage: { inputTokens: counts.fetch('prompt_tokens', 0),
                                           outputTokens: counts.fetch('completion_tokens', 0) } }
      end

      def parse_wire(data, meta, params, responses)
        stream = params[:stream] != false
        return parse_responses_wire(data, meta, stream) if responses

        opts = { xai_completion: @spec[:xai_completion], deepseek_cache: @spec[:deepseek_cache],
                 omit_zero_cache: @spec[:omit_zero_cache], nonstream_provider: @spec[:nonstream_provider],
                 require_finish: @spec[:require_finish], end_user_id: params[:endUserId] }
        stream ? Ai::StreamParser.parse_sse(data, meta, opts) : parse_chat_json(data, meta, opts)
      end

      def parse_responses_wire(data, meta, stream)
        style = @spec[:responses_style] || {}
        return Ai::Responses.parse_sse(data, meta, style) if stream

        Ai::Responses.parse_non_streaming(JSON.parse(data), meta, style)
      end

      def parse_chat_json(data, meta, opts)
        Ai::StreamParser.parse_non_streaming(JSON.parse(data), meta, opts)
      end
    end

    # Chat Completions & Responses API transports for OpenAI-compatible AI provider bonds.
    class Chat
      include LegacyChat

      VENDORS = {
        'openai' => ['OPENAI', 'https://api.openai.com/v1', 'gpt-6-luna'],
        'deepseek' => ['DEEPSEEK', 'https://api.deepseek.com/v1', 'deepseek-flash'],
        'moonshot' => ['MOONSHOT', 'https://api.moonshot.ai/v1', 'kimi-k3.1-pro-highspeed'],
        'xai' => ['XAI', 'https://api.x.ai/v1', 'grok-4.7'],
        'minimax' => ['MINIMAX', 'https://api.minimax.io/v1', 'minimax-m4'],
        'zhipu' => ['ZHIPU', 'https://api.z.ai/api/paas/v4', 'glm-5.4'],
        'alibaba' => ['DASHSCOPE', 'https://dashscope-us.aliyuncs.com/compatible-mode/v1', 'qwen4-max']
      }.freeze

      def initialize(vendor, http: nil, api_key: nil, sleeper: ->(s) { sleep(s) }, **config)
        @vendor = vendor.to_s
        @spec = Ai::ChatVendors::SPECS.fetch(@vendor)
        @config = config
        @http = http
        @sleeper = sleeper
        @api_key = resolve_api_key(api_key)
        @base_url = resolve_base_url
        Ai::KeyGuard.validate!(@vendor, @api_key, custom_base_url?) unless @http
        @model = config[:defaultModel] || config[:model] || @spec[:model]
        @max_tokens = config[:maxTokens] || 4096
      end

      def name = @vendor

      def estimate_image_input_tokens(image, model: nil)
        resolved = resolve_model(model: image[:model] || model)
        Ai::ChatVendors.estimate_image_input_tokens(@vendor, @base_url, image, resolved)
      end

      def models
        response = (@http || HTTP.new).call(:get, "#{legacy_url}/models", headers: auth_headers)
        JSON.parse(response.body).fetch('data').map { |model| model.fetch('id') }
      end

      def chat(params = nil, **options)
        opts = params.is_a?(Hash) ? params.merge(options) : options
        return legacy_chat(opts) if @http

        Enumerator.new { |events| run_chat(opts, events) }
      end

      private

      def resolve_api_key(explicit)
        return explicit unless explicit.nil?
        return @config[:apiKey].to_s if @config.key?(:apiKey)

        found = @spec[:env].filter_map { |var| ENV.fetch(var, nil) }.find { |val| !val.empty? }
        found || default_missing_key
      end

      def default_missing_key
        return '' if @spec[:keyless] || (@spec[:keyless_custom] && custom_base_url?) || !@http

        ENV.fetch(@spec[:env].first)
      end

      def custom_base_url? = !(@config[:baseUrl] || ENV.fetch(@spec[:base_env], nil)).to_s.empty?

      def resolve_base_url
        fallback = @vendor == 'local' ? ENV.fetch('OLLAMA_BASE_URL', @spec[:url]) : @spec[:url]
        (@config[:baseUrl] || ENV.fetch(@spec[:base_env], nil) || fallback).delete_suffix('/')
      end

      def legacy_url = VENDORS.dig(@vendor, 1) || @base_url
      def auth_headers = @api_key.empty? ? {} : { 'Authorization' => "Bearer #{@api_key}" }

      def run_chat(params, events)
        model = resolve_model(params)
        request_id = params[:requestId] || SecureRandom.uuid
        responses = Ai::ChatVendors.use_responses?(@vendor, @base_url, params, @config)
        url, body = build_endpoint_and_body(params, model, token_budget(params), responses)
        meta = { requestId: request_id, endpoint: @vendor == 'local' ? @base_url : url }
        response = execute_request(url, body, model, request_id)
        return emit_http_error(response, events) unless (200..299).cover?(response[:status])

        emit_parsed(response, params, meta, responses, events)
      rescue StandardError
        events << { type: 'error', message: 'AI service error. Please try again.', errorKey: 'ai.error.apiError' }
      end

      def token_budget(params) = params[:maxTokens] || params[:max_tokens] || @max_tokens

      def resolve_model(params) = @config.dig(:modelMap, params[:model] || @model) || params[:model] || @model

      def execute_request(url, body, model, request_id)
        headers = { 'Content-Type' => 'application/json', 'X-Mol-Request-Id' => request_id }.merge(auth_headers)
        Ai::Transport.post_with_retries(url:, body:, headers:, opts: retry_opts(model))
      end

      def build_endpoint_and_body(params, model, max_tokens, responses)
        if responses
          style = @spec[:responses_style] || {}
          return ["#{@base_url}/v1/responses", Ai::Responses.build_body(params, model:, max_tokens:, style:)]
        end

        path = @config[:completionsPath] || (@spec[:path_env] && ENV.fetch(@spec[:path_env], nil)) || @spec[:path]
        body = Ai::ChatVendors.build_chat_body(@vendor, params, model:, max_tokens:, config: @config)
        ["#{@base_url}#{path}", body]
      end

      def retry_opts(model)
        codes = @spec[:quota_codes]
        fail_fast = codes ? ->(txt) { codes.include?(Ai::Transport.parse_error_code(txt)) } : nil
        { provider: @vendor, model:, sleeper: @sleeper, on_rate_limit: @config[:onRateLimit],
          timeout_ms: @spec[:timeout_ms] || Ai::Transport::DEFAULT_TIMEOUT_MS, quota_fail_fast: fail_fast }
      end

      def emit_http_error(response, events)
        detail = Ai::Transport.parse_error_detail(response[:data].to_s, response[:status])
        msg = Ai::Transport.http_error_message(response[:status], detail, @vendor)
        events << { type: 'error', message: msg, errorKey: 'ai.error.apiError' }
      end

      def emit_parsed(response, params, meta, responses, events)
        trace = Ai::Transport.header(response[:headers], 'x-request-id') ||
                Ai::Transport.header(response[:headers], 'request-id')
        meta[:traceId] = trace if trace
        parse_wire(response[:data].to_s, meta, params, responses).each { |evt| events << evt }
      end
    end
  end
end
