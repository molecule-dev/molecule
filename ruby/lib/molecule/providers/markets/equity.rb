# frozen_string_literal: true

require_relative '../../http'
require 'time'

module Molecule
  module Providers
    module Markets
      # Translate vendor responses without retaining request metadata containing credentials.
      class Equity
        # The TypeScript cause object is exposed as structured error details in Ruby.
        class Error < StandardError
          attr_reader :details

          def initialize(message, code = 'UPSTREAM_ERROR', retry_after = nil)
            @details = { code:, retryAfterSeconds: retry_after }.compact
            super(message)
          end
        end

        def initialize(api_key: nil, base_url: self.class::URL, timeout: 10_000, clock: -> { Time.now.utc })
          @api_key = api_key
          @url = base_url.sub(%r{/+\z}, '')
          @timeout = timeout
          @clock = clock
          raise ArgumentError, 'HTTPS required' unless URI(@url).is_a?(URI::HTTPS)
        end

        def self.from_env
          new(base_url: ENV.fetch(self::ENV_KEY.sub('API_KEY', 'BASE_URL'), self::URL))
        end

        def self.sanitize_url(url)
          url.sub(/([?&])#{self::PARAM}=[^&]*/i) { "#{::Regexp.last_match(1)}#{self::PARAM}=REDACTED" }
        end

        private

        def api_key
          key = @api_key || ENV.fetch(self.class::ENV_KEY, nil)
          return key unless key.to_s.empty?

          message = "#{self.class::LABEL} API key not configured. Set #{self.class::ENV_KEY} " \
                    'or pass apiKey to createProvider().'
          raise Error.new(message, 'MISSING_API_KEY')
        end

        def request(path, params, **extra)
          url = "#{@url}/#{path}?#{URI.encode_www_form(params)}"
          result = Molecule::HTTP.get(url, headers: { 'Accept' => 'application/json' }, responseType: 'text',
                                           timeout: @timeout, **extra)
          validate(JSON.parse(result.fetch(:data)))
        rescue Molecule::HTTP::Error => e
          failed(e.response, self.class.sanitize_url(url)) if e.response

          raise Error.new("#{self.class::NAME} request failed."), cause: nil
        rescue JSON::ParserError
          raise Error.new("#{self.class::NAME} returned an invalid response."), cause: nil
        end

        def validate(body)
          raise Error, "#{self.class::NAME} returned an invalid response." unless body.is_a?(Hash)

          body
        end

        def timestamp(milliseconds)
          return @clock.call.getutc.iso8601(3) unless milliseconds.is_a?(Numeric)
          return if milliseconds.abs > 8_640_000_000_000_000

          Time.at(Rational(milliseconds.to_i, 1000)).utc.iso8601(3)
        end

        def iso(date)
          Time.iso8601(date).getutc.iso8601(3)
        rescue ArgumentError
          nil
        end

        def present(value) = (value unless value.to_s.empty?)
        def numeric(value) = (value if value.is_a?(Numeric))
        def encode(value) = URI.encode_uri_component(value)

        def matches(rows, symbol, name, exchange, currency)
          return [] unless rows.is_a?(Array)

          rows.filter_map do |row|
            next unless row && present(row[symbol]) && present(row[name])

            { symbol: row[symbol], name: row[name], exchange: present(row[exchange]),
              currency: present(row[currency]) }.compact
          end
        end
      end
    end
  end
end
