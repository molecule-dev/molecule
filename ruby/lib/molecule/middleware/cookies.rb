# frozen_string_literal: true

require 'openssl'
require 'base64'
require 'uri'
require 'json'
require 'time'
require_relative '../bond'

module Molecule
  class Middleware
    # Rails can replace the parser or its configured factory without changing callers.
    module Cookies
      SLOT = 'middleware:cookie-parser'
      FACTORY = "#{SLOT}:factory".freeze
      HINT = 'Install a cookie parser bond (e.g., @molecule/api-middleware-cookie-parser-express).'

      def self.parser=(instance)
        Bond.bond(SLOT, instance)
      end

      def self.factory=(factory)
        Bond.bond(FACTORY, factory)
      end

      def self.parser? = Bond.bonded?(SLOT)
      def self.factory = Bond.get(FACTORY)

      def self.parser
        Bond.get(SLOT) || raise(Bond::ConfigurationError, "No cookie parser implementation has been bonded. #{HINT}")
      end

      def self.create(*, **)
        maker = factory || raise(Bond::ConfigurationError, "No cookie parser factory has been bonded. #{HINT}")
        maker.call(*, **)
      end

      def self.call(env, &) = parser.call(env, &)

      # Sign with the current key and accept previous keys during rotation.
      class Parser
        def initialize(secret = nil, profile: :express, decode: nil)
          @profile = profile
          @secrets = Array(secret).dup
          @decode = decode || URI::DEFAULT_PARSER.method(:unescape)
          return if secret.nil? || (!@secrets.empty? && @secrets.none? { |key| key.to_s.empty? })

          raise ArgumentError, "Cookie signing secrets must be nonempty#{'.' if profile == :hono}"
        end

        def call(env)
          unless env['molecule.cookies']
            plain, signed = parse(env['HTTP_COOKIE'].to_s)
            env['molecule.cookies'] = plain
            env['molecule.signed_cookies'] = signed
          end
          yield
        end

        def parse(header)
          plain = {}
          signed = {}
          header.split(';').each do |pair|
            key, separator, raw = pair.partition('=')
            name = key.strip
            next if separator.empty? || plain.key?(name) || signed.key?(name)

            assign(name, decode(raw.strip), plain, signed)
          end
          [plain, signed]
        end

        def sign(value)
          raise 'Signed cookies require a configured cookie signing secret.' if @secrets.empty?

          "s:#{value}.#{signature(value, @secrets.first)}"
        end

        def verify(value, mac)
          return false unless mac.bytesize == 43

          @secrets.any? { |key| OpenSSL.fixed_length_secure_compare(signature(value, key), mac) }
        end

        private

        def signature(value, key)
          Base64.strict_encode64(OpenSSL::HMAC.digest('SHA256', key, value)).delete_suffix('=')
        end

        def decode(value)
          value = value[1...-1] if @profile == :express && value.start_with?('"') && value.end_with?('"')
          return value if value.match?(/%(?![\da-f]{2})/i)

          decoded = @decode.call(value)
          decoded.valid_encoding? ? decoded : value
        rescue StandardError
          value
        end

        def assign(name, value, plain, signed)
          return plain[name] = json(value) if @secrets.empty? || !value.start_with?('s:')

          unsigned, separator, mac = value[2..].rpartition('.')
          signed[name] = !separator.empty? && verify(unsigned, mac) && json(unsigned)
        end

        def json(value)
          return value unless value.start_with?('j:')

          data = JSON.parse(value[2..])
          [0, ''].include?(data) ? value : data || value
        rescue JSON::ParserError
          value
        end
      end
    end
  end
end
