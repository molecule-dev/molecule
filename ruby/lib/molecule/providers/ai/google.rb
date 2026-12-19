# frozen_string_literal: true

require 'json'
require 'securerandom'
require 'uri'
require_relative 'transport'
require_relative 'chat_vendors'

module Molecule
  module Providers
    module Ai
      # Request formatting helpers for Google Gemini.
      module GoogleRequest
        # An allow-list on purpose: an id it does not match only sends no thinking block, where a wrong
        # match would fail the whole request. It matches by version number, and gemini-helium (the
        # successor of gemini-4-hydrogen) has none, so it is named here — otherwise its effort levels
        # were never sent.
        THINKING_RE = /gemini-2\.5|gemini-[3-9]|gemini-helium|thinking/i
        SKIP_SIG = 'skip_thought_signature_validator'

        module_function

        def build_body(params, model)
          body = (params[:extraBody] || {}).dup
          sys, contents = build_contents(params[:messages], params[:system])
          body[:systemInstruction] = { parts: [{ text: sys }] } unless sys.empty?
          body[:contents] = contents
          body[:generationConfig] = generation_config(params, model, body[:generationConfig])
          attach_tools(body, params)
          body
        end

        def generation_config(params, model, extra_cfg)
          cfg = (extra_cfg || {}).merge(maxOutputTokens: params[:maxTokens] || 4096)
          cfg[:temperature] = params[:temperature] unless params[:temperature].nil?
          cfg[:stopSequences] = params[:stop] if params[:stop]&.any?
          attach_thinking(cfg, params[:thinking], model)
          cfg
        end

        def attach_thinking(cfg, thinking, model)
          return unless thinking && THINKING_RE.match?(model)

          tc = { includeThoughts: true }
          thinking[:effort] ? tc[:thinkingLevel] = thinking[:effort] : tc[:thinkingBudget] = thinking[:budgetTokens]
          cfg[:thinkingConfig] = tc
        end

        def attach_tools(body, params)
          decls = format_decls(params[:tools])
          has_search = Array(params[:serverTools]).any? { |tool| tool[:type] == 'google_search' }
          tools = build_tool_list(decls, has_search)
          return if tools.empty?

          body[:tools] = tools
          attach_tool_config(body, params[:toolChoice], decls.any? && has_search)
        end

        def format_decls(tools)
          Array(tools).map do |tool|
            { name: tool[:name], description: tool[:description], parameters: tool[:parameters] }
          end
        end

        def build_tool_list(decls, has_search)
          tools = []
          tools << { functionDeclarations: decls } if decls.any?
          tools << { google_search: {} } if has_search
          tools
        end

        def attach_tool_config(body, choice, combined)
          cfg = {}
          if choice == 'required'
            cfg[:functionCallingConfig] = { mode: 'ANY' }
          elsif choice.is_a?(Hash) && choice[:type] == 'tool'
            cfg[:functionCallingConfig] = { mode: 'ANY', allowedFunctionNames: [choice[:name]] }
          end
          cfg[:includeServerSideToolInvocations] = true if combined
          body[:toolConfig] = cfg unless cfg.empty?
        end

        def build_contents(messages, system_prompt)
          sys_parts = [system_prompt].compact
          name_map = {}
          contents = Array(messages).filter_map do |msg|
            if msg[:role].to_s == 'system'
              sys_parts << msg[:content].to_s
              next
            end
            format_content(msg, name_map)
          end
          [sys_parts.reject(&:empty?).join("\n\n"), contents]
        end

        def format_content(msg, name_map)
          role = msg[:role].to_s == 'assistant' ? 'model' : 'user'
          content = msg[:content]
          return { role:, parts: [{ text: content }] } if content.is_a?(String)

          { role:, parts: Array(content).filter_map { |blk| format_part(blk, name_map) } }
        end

        def format_part(blk, name_map)
          type = blk[:type].to_s
          return { text: blk[:text] } if type == 'text'
          if %w[image document audio video].include?(type)
            return { inlineData: { mimeType: blk[:mediaType], data: blk[:data] } }
          end

          format_tool_part(blk, type, name_map)
        end

        def format_tool_part(blk, type, name_map)
          if type == 'tool_use'
            name_map[blk[:id]] = blk[:name]
            { functionCall: { name: blk[:name], args: blk[:input] || {} },
              thoughtSignature: blk[:signature] || SKIP_SIG }
          elsif type == 'tool_result'
            resp = blk[:content].is_a?(Hash) ? blk[:content] : { result: blk[:content] }
            { functionResponse: { name: name_map[blk[:tool_use_id]] || blk[:tool_use_id], response: resp } }
          end
        end
      end

      # Response parsing helpers for Google Gemini.
      module GoogleParser
        module_function

        def emit_success(response, use_stream, meta, events)
          trace = Transport.header(response[:headers], 'x-request-id')
          meta[:traceId] = trace if trace
          state = { input: 0, output: 0, cached: 0, thoughts: nil, call_idx: 0, search: 0 }
          return unless consume_chunks?(response, use_stream, state, meta, events)

          done = { type: 'done', usage: build_usage(state) }
          done[:provider] = meta if use_stream
          events << done
        end

        def consume_chunks?(response, use_stream, state, meta, events)
          chunks = use_stream ? parse_sse_chunks(response[:data].to_s) : [JSON.parse(response[:data].to_s)]
          chunks.each do |chunk|
            if chunk['error']
              events << Transport.stream_error_event(chunk['error'].to_s)
              return false
            end

            process_chunk(chunk, state, meta, events, use_stream)
          end
          true
        end

        def parse_sse_chunks(raw)
          raw.split("\n").filter_map do |line|
            next unless line.start_with?('data:')

            payload = line.sub(/\Adata:\s?/, '').strip
            JSON.parse(payload) unless payload.empty? || payload == '[DONE]'
          rescue JSON::ParserError
            nil
          end
        end

        def process_chunk(chunk, state, meta, events, use_stream)
          record_chunk_meta(chunk, meta)
          Array(chunk['candidates']).each { |cand| process_candidate(cand, state, events) }
          return unless chunk['usageMetadata'].is_a?(Hash)

          update_usage(chunk['usageMetadata'], state)
          events << { type: 'usage', usage: build_usage(state) } if use_stream
        end

        def record_chunk_meta(chunk, meta)
          meta[:model] = chunk['modelVersion'] if chunk['modelVersion'].is_a?(String)
          meta[:responseId] = chunk['responseId'] if chunk['responseId'].is_a?(String)
        end

        def process_candidate(cand, state, events)
          queries = cand.dig('groundingMetadata', 'webSearchQueries')
          state[:search] = [state[:search], queries.size].max if queries.is_a?(Array)
          Array(cand.dig('content', 'parts')).each { |part| emit_part(part, state, events) }
        end

        def emit_part(part, state, events)
          if part['thought'] && part['text']
            events << { type: 'thinking', content: part['text'] }
          elsif part['text'].is_a?(String) && !part['text'].empty?
            events << { type: 'text', content: part['text'] }
          elsif part['functionCall']
            emit_function_call(part, state, events)
          end
        end

        def emit_function_call(part, state, events)
          fn = part['functionCall']
          id = "call_#{state[:call_idx] += 1}"
          events << { type: 'tool_use_start', id:, name: fn['name'] }
          evt = { type: 'tool_use', id:, name: fn['name'], input: fn['args'] || {} }
          evt[:signature] = part['thoughtSignature'] if part['thoughtSignature']
          events << evt
        end

        def update_usage(meta, state)
          return unless meta.is_a?(Hash)

          { 'promptTokenCount' => :input, 'candidatesTokenCount' => :output,
            'cachedContentTokenCount' => :cached, 'thoughtsTokenCount' => :thoughts }.each do |key, field|
            state[field] = meta[key] if meta[key].is_a?(Numeric)
          end
        end

        def build_usage(state)
          thoughts = state[:thoughts].to_i
          out = { inputTokens: [0, state[:input] - state[:cached]].max, outputTokens: state[:output] + thoughts }
          out[:cacheReadInputTokens] = state[:cached] if state[:cached].positive?
          add_optional_usage(out, state, thoughts)
        end

        def add_optional_usage(out, state, thoughts)
          out[:reasoningOutputTokens] = state[:thoughts] unless state[:thoughts].nil?
          out[:meteredOutputTokens] = state[:output] if thoughts.positive?
          out[:webSearchRequests] = state[:search] if state[:search].positive?
          out
        end
      end

      # Google Gemini API provider matching @molecule/api-ai-google.
      class Google
        DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
        # The default follows the PUBLISHED @molecule/api-ai-google at the version pinned in
        # ruby/package.json, not the workspace source: the parity suite replays a model-less
        # request against that package, so a default ahead of the pin fails molecule CI and with
        # it the Release that would publish the new one (2026-12-18, gemini-helium). A new default
        # moves in together with that pin, as gemini-helium did with 1.3.11.
        DEFAULT_MODEL = 'gemini-helium'

        def initialize(sleeper: ->(s) { sleep(s) }, **config)
          @sleeper = sleeper
          raw_url = config[:baseUrl] || ENV.fetch('GOOGLE_AI_BASE_URL', nil)
          @base_url = (raw_url || DEFAULT_BASE_URL).delete_suffix('/')
          @model = config[:model] || ENV.fetch('GOOGLE_AI_MODEL', nil) || DEFAULT_MODEL
          @api_key = config.fetch(:apiKey) { ENV.fetch('GOOGLE_AI_API_KEY', '') }.to_s
          KeyGuard.validate!('google', @api_key, !raw_url.to_s.empty?)
          @on_rate_limit = config[:onRateLimit]
        end

        def name = 'google'

        def chat(params = nil, **options)
          opts = params.is_a?(Hash) ? params.merge(options) : options
          Enumerator.new { |events| run_chat(opts, events) }
        end

        private

        def run_chat(params, events)
          model = params[:model] || @model
          use_stream = params[:stream] != false
          request_id = params[:requestId] || SecureRandom.uuid
          meta = { requestId: request_id, endpoint: @base_url }
          response = send_request(model, use_stream, request_id, GoogleRequest.build_body(params, model))
          return emit_http_error(response, events) unless (200..299).cover?(response[:status])

          GoogleParser.emit_success(response, use_stream, meta, events)
        rescue StandardError
          events << { type: 'error', message: 'AI service error. Please try again.', errorKey: 'ai.error.apiError' }
        end

        def send_request(model, use_stream, request_id, body)
          action = use_stream ? 'streamGenerateContent?alt=sse' : 'generateContent'
          url = "#{@base_url}/models/#{URI.encode_uri_component(model)}:#{action}"
          headers = { 'Content-Type' => 'application/json', 'X-Mol-Request-Id' => request_id }
          headers['X-Goog-Api-Key'] = @api_key unless @api_key.empty?
          Transport.post_with_retries(url:, body:, headers:,
                                      opts: { retry_statuses: [429, 500, 503], sleeper: @sleeper,
                                              provider: name, model:, on_rate_limit: @on_rate_limit })
        end

        def emit_http_error(response, events)
          detail = Transport.parse_error_detail(response[:data].to_s, response[:status])
          events << { type: 'error', message: Transport.http_error_message(response[:status], detail),
                      errorKey: 'ai.error.apiError' }
        end
      end
    end
  end
end
