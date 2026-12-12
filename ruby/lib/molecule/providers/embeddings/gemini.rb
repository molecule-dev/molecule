# frozen_string_literal: true

require 'base64'
require_relative 'base'

module Molecule
  module Providers
    module Embeddings
      # Gemini task prefixes apply once to each nonempty text part.
      module GeminiParts
        TASKS = { 'search' => 'search result', 'question-answering' => 'question answering',
                  'fact-checking' => 'fact checking', 'code-retrieval' => 'code retrieval',
                  'classification' => 'classification', 'clustering' => 'clustering',
                  'similarity' => 'sentence similarity' }.freeze
        MEDIA = { image: 'image/png', audio: 'audio/wav', video: 'video/mp4' }.freeze

        def modalities = %w[text image audio video]
        def embedding_task?(value) = TASKS.key?(value)

        def prefix(text, params)
          return text if @config[:applyPrefixes] == false || /\A(task|title): /.match?(text)

          task = params[:task] || @config[:task] || 'search'
          return "title: none | text: #{text}" unless query?(params, task)

          "task: #{TASKS.fetch(task, 'undefined')} | query: #{text}"
        end

        private

        def query?(params, task)
          params[:inputType] == 'query' || %w[classification clustering similarity].include?(task)
        end

        def content_parts(input, params)
          text = input[:text].to_s.gsub(/\s*<\|(image|audio|video)\|>/, '').strip
          parts = text.empty? ? [] : [{ text: prefix(text, params) }]
          MEDIA.each_key { |kind| parts << media_part(input[kind], kind) if input.key?(kind) }
          raise Error, 'Gemini embeddings: an embedContent input needs text, image, audio or video' if parts.empty?

          parts
        end

        def media_part(source, kind)
          unless source.is_a?(Hash)
            raise Error, "Gemini embeddings need the #{kind}'s MIME type — pass { data, mimeType } " \
                         "(e.g. { data: bytes, mimeType: '#{MEDIA[kind]}' })."
          end

          encode_part(source.fetch(:data), source.fetch(:mimeType))
        end

        def encode_part(data, mime_type)
          if data.is_a?(String) && data.encoding != Encoding::BINARY
            return { file_data: { mime_type:, file_uri: data } }
          end

          bytes = data.is_a?(Array) ? data.pack('C*') : data
          { inline_data: { mime_type:, data: Base64.strict_encode64(bytes) } }
        end
      end

      # Bounded batches use a header for the key and accept only recognized error codes.
      class Gemini < Base
        include GeminiParts

        URL = 'https://generativelanguage.googleapis.com/v1beta'
        LIMITS = { success: 8_388_608, error: 8192 }.freeze
        CODES = %w[INVALID_ARGUMENT FAILED_PRECONDITION RESOURCE_EXHAUSTED PERMISSION_DENIED UNAUTHENTICATED
                   NOT_FOUND INTERNAL UNAVAILABLE DEADLINE_EXCEEDED CANCELLED DATA_LOSS UNIMPLEMENTED
                   OUT_OF_RANGE ALREADY_EXISTS ABORTED UNKNOWN].freeze
        MISSING = 'GOOGLE_AI_API_KEY is not set — Gemini embeddings is disabled. Google AI (Gemini) API key — ' \
                  'Create a Gemini API key in Google AI Studio. Get it at https://aistudio.google.com/apikey ' \
                  'and add it to api/.env.'

        def name = 'gemini'

        def embed(params)
          run(Array(params.fetch(:input)).map { |text| [{ text: prefix(text, params) }] }, params)
        end

        def embed_content(params)
          run(params.fetch(:inputs).map { |item| content_parts(item, params) }, params)
        end

        private

        def run(parts, params)
          model = params[:model] || default_model
          result = empty(model)
          return result if parts.empty?

          dimensions = validate_dimensions(params)
          url, headers = target(model)
          parts.each_slice(batch_size) do |batch|
            requests = batch.map { |value| entry(value, model, dimensions) }
            append(result, fetch(url, headers, requests), batch.length)
          end
          result
        end

        def default_model = @config[:defaultModel] || 'gemini-embedding-2'

        def batch_size
          size = @config[:maxBatchSize]
          size.is_a?(Numeric) && size.finite? && size >= 1 ? size.floor : 100
        end

        def entry(parts, model, dimensions)
          { model: "models/#{model}", content: { parts: }, output_dimensionality: dimensions }.compact
        end

        def validate_dimensions(params)
          size = params[:dimensions] || @config[:dimensions]
          return size if size.nil? || (size.is_a?(Integer) && size.between?(128, 3072))

          raise Error, "Gemini embeddings: dimensions must be an integer from 128 to 3072 (got #{size})"
        end

        def api_key
          @config.fetch(:apiKey) { ENV['GOOGLE_AI_API_KEY'] || ENV['GEMINI_API_KEY'] || '' }
        end

        def target(model)
          base = (@config[:baseUrl] || ENV['GOOGLE_AI_BASE_URL'] || URL).sub(%r{/+\z}, '')
          host = endpoint(base).hostname.downcase
          key = api_key
          raise Error, MISSING if key.empty? && host == 'generativelanguage.googleapis.com'

          headers = { 'content-type' => 'application/json' }
          headers['x-goog-api-key'] = key unless key.empty?
          ["#{base}/models/#{URI.encode_uri_component(model)}:batchEmbedContents", headers]
        end

        def append(result, data, size)
          rows = data[:embeddings]
          unless rows.is_a?(Array) && rows.size == size
            failed(200, 'Embedding response count did not match the request.')
          end
          rows.each do |row|
            vector = row[:values] if row.is_a?(Hash)
            failed(200, 'Embedding response contained an invalid dense vector.') unless dense?(vector)
            result[:embeddings] << vector
          end
          add_tokens(result, data[:usageMetadata])
        end

        def add_tokens(result, usage)
          return unless usage.is_a?(Hash)

          tokens = token_count(usage[:promptTokenCount])
          result[:usage].transform_values! { |count| count + tokens }
        end

        def connection_error = failed(502)

        def failed(status, message = 'Gemini request failed.', code = nil)
          code = nil unless CODES.include?(code)
          detail = [status, code].compact.join(' ')
          raise Error.new("Gemini Embeddings API error (HTTP #{detail}): #{message}", status, code), cause: nil
        end

        def fetch(url, headers, requests)
          4.times do |attempt|
            response = request(url, headers, { requests: }, LIMITS)
            return parse(response) unless attempt < 3 && [429, 500, 503].include?(response[:status])

            @sleeper.call(delay(response.dig(:headers, 'retry-after'), attempt, round: :floor))
          end
        end

        def parse(response)
          success = (200..299).cover?(response[:status])
          data = decode(response[:data].to_s, LIMITS[success ? :success : :error])
          error = data[:error] if data.is_a?(Hash)
          failed(response[:status], 'Gemini request failed.', error.is_a?(Hash) && error[:status]) unless success
          connection_error unless data.is_a?(Hash)
          data
        end

        def decode(text, limit)
          JSON.parse(text, symbolize_names: true) if text.bytesize <= limit
        rescue JSON::ParserError
          nil
        end
      end
    end
  end
end
