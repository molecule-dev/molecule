# frozen_string_literal: true

require_relative '../../http'
require 'time'

module Molecule
  module Providers
    module Markets
      # Preserve rate-limit metadata without including URLs or authentication headers in errors.
      class Crypto
        # Retry delay supplied in seconds or as an HTTP date.
        class RateLimitedError < StandardError
          attr_reader :retry_after_seconds

          def initialize(label, header)
            @retry_after_seconds = parse(header.to_s.strip)
            super("#{label} API rate limit exceeded (HTTP 429)")
          end

          def parse(value)
            number = Float(value, exception: false)
            return number.floor if number&.finite? && number >= 0

            [(Time.httpdate(value) - Time.now).ceil, 0].max
          rescue ArgumentError
            nil
          end
        end

        # Other upstream failures retain their HTTP status.
        class HttpError < StandardError
          attr_reader :status

          def initialize(label, status)
            @status = status
            super("#{label} API request failed with status #{status}")
          end
        end

        def self.from_env
          new(api_key: ENV.fetch("#{self::ENV_KEY}_API_KEY", nil),
              base_url: ENV.fetch("#{self::ENV_KEY}_BASE_URL", nil))
        end

        def initialize(api_key: nil, base_url: nil, timeout: 10_000, clock: -> { Time.now.utc })
          @api_key = api_key unless api_key.to_s.empty?
          @url = base_url.to_s.empty? ? default_url : base_url
          @clock = clock
          @timeout = timeout
          raise ArgumentError, 'HTTPS required' unless URI(@url).is_a?(URI::HTTPS)
        end

        def list_coins(options = nil)
          options ||= {}
          currency = options[:vs_currency] || options[:vsCurrency] || 'usd'
          limit = options.fetch(:limit, 100)
          page = options.fetch(:page, 1)
          direction = options[:order] == 'market-cap-asc' ? 'asc' : 'desc'
          listings(currency, limit, page, direction).map { |row| market_row(row, currency) }
        end

        private

        def numeric(value) = (value if value.is_a?(Numeric))

        def timestamp(value)
          time = case value
                 when Numeric then Time.at(value)
                 when String then Time.iso8601(value)
                 else @clock.call
                 end
          time.getutc.iso8601(3)
        rescue ArgumentError
          nil
        end

        def get(path, params = {})
          url = "#{@url}/#{path}"
          url += "?#{URI.encode_www_form(params)}" unless params.empty?
          headers = { 'Accept' => 'application/json' }
          headers[self.class::HEADER] = @api_key if @api_key
          result = Molecule::HTTP.get(url, headers:, timeout: @timeout, responseType: 'text')
          JSON.parse(result.fetch(:data))
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          fail_response(e.response)
        end

        def fail_response(response)
          if response[:status] == 429
            raise RateLimitedError.new(self.class::LABEL, response.dig(:headers, 'retry-after')), cause: nil
          end

          raise HttpError.new(self.class::LABEL, response[:status]), cause: nil
        end
      end
    end
  end
end
