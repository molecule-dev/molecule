# frozen_string_literal: true

require 'ipaddr'
require_relative '../../http'

module Molecule
  module Providers
    module Hosted
      # Preserve the broker status and localization key separately from the message.
      class ServiceError < StandardError
        attr_reader :status, :error_key

        def initialize(message, status, key = nil)
          @status = status
          @error_key = key
          super(message)
        end
      end

      # Bearer credentials may only be sent over TLS or to a private development service.
      class Service
        URL = 'https://api.molecule.dev/api/v1/services'
        MISSING = 'MOLECULE_API_KEY is not set. Create a project API key on molecule.dev ' \
                  '(or with `mlcl apikey create`) and put it in the API .env.'
        HINTS = { 429 => 'Too many requests for this project right now. Slow down and retry.',
                  503 => 'molecule.dev has paused this service briefly. Retry after the Retry-After delay.' }.freeze

        def initialize(**config)
          @key = config.fetch(:apiKey) { ENV.fetch('MOLECULE_API_KEY', '') }
          @url = endpoint(config.fetch(:servicesUrl) { ENV.fetch('MOLECULE_SERVICES_URL', URL) })
          @timeout = config.fetch(:timeoutMs, 15_000)
        end

        def name = 'molecule'

        private

        def endpoint(raw)
          url = raw.sub(%r{/+\z}, '')
          parsed = URI(url)
          raise ArgumentError, 'Invalid MOLECULE_SERVICES_URL' unless valid_base?(parsed)
          return url if parsed.scheme == 'https' || private_host?(parsed.hostname.downcase)

          raise ArgumentError, 'MOLECULE_SERVICES_URL must use https for public hosts'
        end

        def valid_base?(parsed)
          parsed.is_a?(URI::HTTP) && parsed.host && !parsed.userinfo && !parsed.query && !parsed.fragment
        end

        def private_host?(host)
          return true if host == 'localhost' || host.end_with?('.docker.internal')

          address = IPAddr.new(host)
          address.loopback? || (address.ipv4? && address.private?)
        rescue IPAddr::InvalidAddressError
          false
        end

        def validate_size(value, max, label)
          size = value.encode('UTF-16LE').bytesize / 2
          return if size <= max

          raise ServiceError.new("The #{label} is #{size} characters. #{hint(413)}", 413,
                                 'hostedServices.error.inputTooLarge')
        end

        def request(path, **body)
          raise ServiceError.new(MISSING, 401, 'hostedServices.error.tokenInvalid') if @key.empty?

          headers = { 'authorization' => "Bearer #{@key}", 'content-type' => 'application/json' }
          response = exchange(path, body, headers)
          data = parse(response)
          status = response.fetch(:status)
          return data if (200..299).cover?(status)

          message = "molecule.dev #{path} failed (#{status}): #{data[:error] || 'error'}"
          raise ServiceError.new([message, hint(status)].compact.join(' '), status, data[:errorKey])
        end

        def exchange(path, body, headers)
          Molecule::HTTP.post("#{@url}/#{path}", body, headers:, timeout: @timeout, responseType: 'text',
                                                       redirect: 'error')
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          e.response
        end

        def parse(response)
          text = response.fetch(:data)
          text.empty? ? {} : JSON.parse(text, symbolize_names: true)
        rescue JSON::ParserError
          raise ServiceError.new("molecule.dev returned #{response[:status]} with a non-JSON body.", response[:status])
        end

        def hint(status)
          case status
          when 401
            'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or ' \
            "\"broker:#{self.class::SCOPE}\" scope, and not revoked."
          when 402
            "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, " \
            "or bond another #{self.class::KIND} provider."
          when 413 then self.class::LIMIT
          else HINTS[status]
          end
        end
      end
    end
  end
end
