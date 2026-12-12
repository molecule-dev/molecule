# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Embeddings
      # Ordered dense vectors from OpenAI-compatible endpoints.
      class OpenAI < Base
        LIMITS = { success: 170_000_000, error: 0 }.freeze

        def initialize(**options)
          super
          @key = options.fetch(:apiKey) { ENV.fetch('OPENAI_API_KEY', '') }
          @model = options[:defaultModel] || 'text-embedding-3-small'
          @size = options.fetch(:maxBatchSize, 2048)
          configure_url(options[:baseUrl])
          return if @size.is_a?(Integer) && SAFE.cover?(@size)

          raise Error, 'OpenAI embedding batch size must be a positive integer'
        end

        def name = 'openai'

        def embed(params)
          model = params[:model] || @model
          result = empty(model)
          inputs = Array(params.fetch(:input))
          return result if inputs.empty?
          raise Error, 'Set OPENAI_API_KEY to use OpenAI embeddings.' if @official && @key.empty?

          dimensions = params[:dimensions] || @config[:dimensions]
          inputs.each_slice(@size) { |input| append(result, input:, model:, dimensions:) }
          result
        end

        private

        def configure_url(base)
          base = ENV.fetch('OPENAI_BASE_URL', nil) if base.to_s.empty?
          base = 'https://api.openai.com' if base.to_s.empty?
          base = base.sub(%r{/+\z}, '')
          @official = endpoint(base).hostname.downcase == 'api.openai.com'
          @url = "#{base}#{'/v1' unless base.end_with?('/v1')}/embeddings"
        end

        def append(result, **params)
          data = fetch(params.compact.merge(encoding_format: 'float'))
          result[:embeddings].concat(vectors(data[:data], params[:input].size))
          result[:model] = data[:model].is_a?(String) ? data[:model] : params[:model]
          add_usage(result, data[:usage])
        end

        def add_usage(result, usage)
          return unless usage.is_a?(Hash)

          result[:usage][:promptTokens] += token_count(usage[:prompt_tokens])
          result[:usage][:totalTokens] += token_count(usage[:total_tokens])
        end

        def vectors(rows, size)
          output = Array.new(size)
          rows.each { |row| insert(output, row) } if rows.is_a?(Array)
          raise Error, 'Embedding response contained an invalid dense vector.' unless output.all? { |v| dense?(v) }

          output
        end

        def insert(output, row)
          index = row[:index] if row.is_a?(Hash)
          unless index.is_a?(Integer) && index.between?(0, output.length - 1) && output[index].nil?
            raise Error, 'OpenAI returned an invalid embedding index.'
          end

          output[index] = row.fetch(:embedding, nil)
        end

        def connection_error = raise(Error, 'Vendor connection failed.', cause: nil)

        def fetch(body)
          headers = { 'content-type' => 'application/json' }
          headers['authorization'] = "Bearer #{@key}" unless @key.empty?
          4.times do |attempt|
            response = request(@url, headers, body, LIMITS)
            status = response.fetch(:status)
            return parse(response) if (200..299).cover?(status)

            failed(status) unless attempt < 3 && [429, 503, 529].include?(status)
            @sleeper.call(delay(response.dig(:headers, 'retry-after'), attempt))
          end
        end

        def failed(status)
          detail = status == 429 ? 'Vendor rate limit' : 'Vendor request failed'
          raise Error.new("#{detail} (HTTP #{status}).", status)
        end

        def parse(response)
          text = response[:data].to_s
          if response[:oversized] || text.bytesize > LIMITS[:success]
            raise Error, 'Vendor JSON response exceeded the size limit.'
          end

          data = JSON.parse(text, symbolize_names: true)
          raise Error, 'Embedding response was not a JSON object.' unless data.is_a?(Hash)

          data
        rescue JSON::ParserError
          raise Error, 'Vendor returned invalid JSON.', cause: nil
        end
      end
    end
  end
end
