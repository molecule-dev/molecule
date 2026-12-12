# frozen_string_literal: true

require 'time'
require 'openssl'
require_relative 'service'

module Molecule
  module Providers
    module Hosted
      # Broker errors may expose only recognized error codes and a retry delay.
      class BrokerError < ServiceError
        attr_reader :retry_after_seconds

        def initialize(message, status, key, retry_after)
          @retry_after_seconds = parse_delay(retry_after.to_s.strip)
          super(message, status, key)
        end

        private

        def parse_delay(value)
          return if value.empty?

          seconds = Float(value, exception: false) || [0, Time.httpdate(value) - Time.now].max
          seconds.ceil if seconds.finite? && seconds >= 0
        rescue ArgumentError
          nil
        end
      end

      # Bound reads on the transport and check injected client responses independently.
      class Bounded < Service
        KEYS = %w[hostedServices.error.invalidInput hostedServices.error.inputTooLarge
                  hostedServices.error.tokenInvalid hostedServices.error.invalidResponse broker.error.capacityPaused
                  broker.error.budgetExceeded broker.error.rateLimited broker.error.disabled
                  broker.error.scopeInsufficient].freeze
        MAX_BYTES = 8_388_608

        def initialize(**config)
          super(timeoutMs: 60_000, **config)
        end

        private

        def scope = self.class::SCOPE
        def length(value) = value.encode('UTF-16LE').bytesize / 2

        def authorize
          return unless @key.empty?

          raise ServiceError.new("Set MOLECULE_API_KEY to use hosted #{scope}.", 401,
                                 'hostedServices.error.tokenInvalid')
        end

        def invalid(message)
          raise ServiceError.new(message, 400, 'hostedServices.error.invalidInput')
        end

        def oversized(message)
          raise ServiceError.new(message, 413, 'hostedServices.error.inputTooLarge')
        end

        def malformed(message, key = 'invalidResponse')
          raise ServiceError.new(message, 502, "hostedServices.error.#{key}")
        end

        def failure(status) = "The hosted #{scope} service returned HTTP #{status}."

        def fetch_result(path, body)
          headers = { 'authorization' => "Bearer #{@key}", 'content-type' => 'application/json' }
          limits = { success: self.class::MAX_BYTES, error: 8192 }
          Molecule::HTTP.post("#{@url}/#{path}", body, headers:, responseType: 'text', response_limits: limits,
                                                       redirect: 'manual', timeout: @timeout)
        rescue Molecule::HTTP::ResponseLimit => e
          { status: e.status, headers: e.headers, data: '' }
        rescue Molecule::HTTP::Error => e
          e.response || raise(ServiceError.new(failure(502), 502))
        rescue IOError, SystemCallError, SocketError, Timeout::Error, Molecule::HTTP::AbortError, OpenSSL::SSL::SSLError
          raise ServiceError.new(failure(502), 502)
        end

        def request(path, **body)
          authorize
          response = fetch_result(path, body)
          status = response.fetch(:status)
          success = status.between?(200, 299)
          data = read_json(response[:data], success)
          refused(response, data) unless success
          malformed("The hosted #{scope} response must be an object.", 'upstreamFailed') unless data.is_a?(Hash)
          data
        end

        def read_json(text, success)
          limit = success ? self.class::MAX_BYTES : 8192
          return JSON.parse(text, symbolize_names: true) if text.bytesize <= limit

          raise JSON::ParserError
        rescue JSON::ParserError
          raise ServiceError.new(failure(502), 502) if success
        end

        def refused(response, data)
          status = response.fetch(:status)
          key = data.values_at(:errorKey, :code).find { |v| self.class::KEYS.include?(v) } if data.is_a?(Hash)
          delay = response.dig(:headers, 'retry-after')
          raise BrokerError.new(hint(status) || failure(status), status, key, delay)
        end
      end
    end
  end
end
