# frozen_string_literal: true

require 'time'
require_relative '../../http'

module Molecule
  module Providers
    module Embeddings
      # Never include response bodies or authentication headers in client errors.
      class Error < StandardError
        attr_reader :status, :code

        def initialize(message, status = nil, code = nil)
          @status = status
          @code = code
          super(message)
        end
      end

      # Shared transport for non-streaming embedding batches.
      class Base
        INVALID = 'An HTTP(S) base URL without credentials or a query is required'
        SAFE = 1..9_007_199_254_740_991

        def initialize(sleeper: ->(seconds) { sleep(seconds) }, **config)
          @config = config
          @sleeper = sleeper
        end

        def embed_query(text) = embed(input: text, inputType: 'query')[:embeddings].first
        def embed_documents(texts) = embed(input: texts, inputType: 'document')[:embeddings]

        private

        def endpoint(base)
          uri = URI(base)
          raise Error, INVALID unless uri.is_a?(URI::HTTP) && uri.host && !uri.userinfo && !uri.query && !uri.fragment

          uri
        rescue URI::InvalidURIError
          raise Error, INVALID
        end

        def request(url, headers, body, limits)
          Molecule::HTTP.post(url, body, headers:, responseType: 'text', redirect: 'manual', timeout: 60_000,
                                         response_limits: limits)
        rescue Molecule::HTTP::ResponseLimit => e
          { status: e.status, headers: e.headers, oversized: true }
        rescue Molecule::HTTP::Error => e
          e.response || connection_error
        rescue StandardError
          connection_error
        end

        def delay(header, attempt, round: :ceil)
          seconds = Float(header, exception: false)&.public_send(round)
          seconds ||= [0, (Time.httpdate(header.to_s) - Time.now).ceil].max
          seconds.negative? ? 2**attempt : [seconds, 60].min
        rescue ArgumentError, FloatDomainError
          2**attempt
        end

        def dense?(vector)
          vector.is_a?(Array) && !vector.empty? && vector.all? { |n| n.is_a?(Numeric) && n.finite? }
        end

        def empty(model)
          { embeddings: [], model:, usage: { promptTokens: 0, totalTokens: 0 } }
        end

        def token_count(value)
          value.is_a?(Numeric) && value.finite? && value >= 0 && value == value.to_i ? value.to_i : 0
        end
      end
    end
  end
end
