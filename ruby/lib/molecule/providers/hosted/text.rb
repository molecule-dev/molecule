# frozen_string_literal: true

require_relative 'extraction'

module Molecule
  module Providers
    module Hosted
      # Validate all inputs before sending the first batch. Keep vectors in input order.
      class Embeddings < Bounded
        KIND = 'embeddings'
        SCOPE = 'embeddings'
        LIMIT = nil
        MAX_BYTES = 64_000_000

        def initialize(**config)
          super
          @model = config.fetch(:defaultModel, 'text-embedding-3-small')
          @dimensions = config[:dimensions]
        end

        def embed(params)
          authorize
          model = params[:model] || @model
          dimensions = params[:dimensions] || @dimensions
          body = { model: }
          body[:dimensions] = dimensions if dimensions && dimensions != 0
          result = { embeddings: [], model:, usage: { promptTokens: 0, totalTokens: 0 } }
          batches(Array(params[:input])).each { |batch| append(result, body.merge(input: batch)) }
          result
        end

        def embed_query(text) = embed(input: text)[:embeddings].first
        def embed_documents(texts) = embed(input: texts)[:embeddings]

        private

        def batches(inputs)
          chars = 0
          inputs.each_with_object([]) do |text, output|
            size = input_size(text)
            split = output.empty? || output.last.size >= 256 || chars + size > 400_000
            output << [] if split
            chars = 0 if split
            output.last << text
            chars += size
          end
        end

        def input_size(text)
          size = length(text)
          return size if size <= 32_000

          oversized("One input is #{size} characters; the hosted service accepts at most 32000 per input. " \
                    'Split long documents into chunks before embedding.')
        end

        def append(result, body)
          part = request('embeddings/embed', **body)
          vectors = part[:embeddings]
          unless valid?(vectors, body[:input].size)
            malformed('The hosted embeddings response contained invalid vectors.')
          end
          result[:embeddings].concat(vectors)
          result[:model] = part[:model].is_a?(String) ? part[:model] : body[:model]
          add_usage(result[:usage], part[:usage])
        end

        def valid?(vectors, count)
          return false unless vectors.is_a?(Array) && vectors.size == count

          vectors.all? { |vector| valid_vector?(vector) }
        end

        def valid_vector?(vector)
          vector.is_a?(Array) && !vector.empty? && vector.all? { |value| value.is_a?(Numeric) && value.finite? }
        end

        def add_usage(totals, usage)
          return unless usage.is_a?(Hash)

          totals.each_key do |key|
            value = usage[key]
            totals[key] += value if value.is_a?(Integer) && value >= 0
          end
        end
      end

      # Hosted summaries expose a smaller set of parameters than local model providers.
      class Summarization < Bounded
        SCOPE = 'summarization'
        KEYS = (Bounded::KEYS - ['broker.error.capacityPaused'] + ['hostedServices.error.allowance']).freeze
        NUMBERS = { maxWords: 500, maxLength: 1000, sentences: 10, attempts: 5 }.freeze
        HINTS = {
          401 => 'Check MOLECULE_API_KEY and its broker or broker:ai-summarization scope.',
          402 => "The project's included summarization allowance is exhausted.",
          413 => 'Summarization input exceeds the 100,000 character limit.',
          429 => 'The project is making too many requests. Retry after the rate limit.',
          503 => 'The summarization service is temporarily unavailable.'
        }.freeze

        def summarize(input)
          validate_text(input[:text])
          validate_options(input)
          body = input.slice(:text, :focus, :format, *NUMBERS.keys)
          signal = input[:signal]
          result = signal ? signal.run { summarize_text(body) } : summarize_text(body)
          return result if result[:summary].is_a?(String)

          malformed('The service returned no summary text.')
        end

        private

        def summarize_text(body) = request('summarization/summarize', **body)

        def hint(status) = HINTS[status]

        def validate_text(text)
          invalid('"text" must be non-empty text.') unless text.is_a?(String) && !text.empty?
          size = length(text)
          oversized("The text is #{size} characters; the limit is 100000. #{hint(413)}") if size > 100_000
        end

        def validate_options(input)
          NUMBERS.each do |key, max|
            next unless input.key?(key)

            value = input[key]
            invalid(%("#{key}" must be an integer.)) unless value.is_a?(Integer)
            invalid(%("#{key}" must be between 1 and #{max}.)) unless value.between?(1, max)
          end
          validate_style(input)
        end

        def validate_style(input)
          focus = input.fetch(:focus, '')
          invalid('"focus" must be text of up to 2000 characters.') unless focus.is_a?(String) && length(focus) <= 2000
          return if %w[paragraph bullets tldr].include?(input.fetch(:format, 'paragraph'))

          invalid('"format" must be one of: paragraph, bullets, tldr.')
        end
      end

      TEXT_FACTORIES = { 'ai-embeddings' => Embeddings, 'ai-summarization' => Summarization,
                         'document-text' => DocumentText, 'ocr' => Ocr }.to_h do |name, provider|
        ["#{name}-molecule", [name.to_sym, -> { provider.new }]]
      end.freeze
    end
  end
end
