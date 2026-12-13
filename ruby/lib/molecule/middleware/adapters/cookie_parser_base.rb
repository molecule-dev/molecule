# frozen_string_literal: true

require 'base64'
require 'json'
require 'openssl'
require 'uri'
require_relative '../cookie_header'

module Molecule
  class Middleware
    module Adapters
      # Shared Express-compatible HMAC cookie signing, serialization, and parsing for Fastify/NestJS.
      module CookieParserBase
        MAC_PATTERN = %r{\A[A-Za-z0-9+/]{43}\z}

        module_function

        def sign_cookie(value, secret)
          mac = Base64.strict_encode64(OpenSSL::HMAC.digest('SHA256', secret, value)).delete_suffix('=')
          "s:#{value}.#{mac}"
        end

        def unsign_cookie(signed, secrets)
          value, sep, mac = signed.rpartition('.')
          return false if sep.empty? || !MAC_PATTERN.match?(mac)

          matched = secrets.any? do |secret|
            expected = Base64.strict_encode64(OpenSSL::HMAC.digest('SHA256', secret, value)).delete_suffix('=')
            OpenSSL.fixed_length_secure_compare(expected, mac)
          end
          matched ? value : false
        end

        def serialize_cookie(name, value, options = {}, secret = nil, now: -> { Time.now })
          opts = options.transform_keys(&:to_sym)
          if opts[:signed]
            raise 'Signed cookies require a configured cookie signing secret.' if secret.to_s.empty?

            value = sign_cookie(value, secret)
            opts = opts.merge(signed: false)
          end
          Cookies::Header.new(nil, now:).serialize(name, value, **opts)
        end

        def json_cookie(value)
          return value unless value.start_with?('j:')

          parsed = JSON.parse(value[2..])
          [false, 0, '', nil].include?(parsed) ? value : parsed
        rescue JSON::ParserError
          value
        end

        def cookie_parser_factory(secret = nil, decode: nil)
          secrets = normalize_secrets(secret)
          decoder = decode || URI::DEFAULT_PARSER.method(:unescape)
          Parser.new(secrets, decoder)
        end

        def normalize_secrets(secret)
          return [] if secret.nil?

          list = secret.is_a?(Array) ? secret.dup : [secret]
          if list.empty? || list.any? { |item| item.nil? || item.to_s.empty? }
            raise TypeError, 'Cookie signing secrets must be nonempty.'
          end

          list
        end

        # Middleware populating req.cookies, req.signed_cookies, and req.secret.
        class Parser
          def initialize(secrets, decoder)
            @secrets = secrets
            @decoder = decoder
          end

          def call(req, _res, next_fn)
            return next_fn.call if req.cookies

            cookies = {}
            signed = {}
            req.cookies = cookies
            req.signed_cookies = signed
            req.secret = @secrets.first if req.respond_to?(:secret=)
            parse_header(cookie_header(req), cookies, signed)
            next_fn.call
          end

          private

          def cookie_header(req)
            raw = req.headers ? req.headers['cookie'] : nil
            raw.is_a?(Array) ? raw.join('; ') : raw.to_s
          end

          def parse_header(header, cookies, signed)
            header.split(';').each do |pair|
              key, sep, raw = pair.partition('=')
              name = key.strip
              next if sep.empty? || name.empty? || cookies.key?(name) || signed.key?(name)

              assign(name, decode_value(raw.strip), cookies, signed)
            end
          end

          def decode_value(raw)
            raw = raw[1...-1] if raw.start_with?('"') && raw.end_with?('"')
            return raw if raw.match?(/%(?![\da-f]{2})/i)

            decoded = @decoder.call(raw)
            decoded.valid_encoding? ? decoded : raw
          rescue StandardError
            raw
          end

          def assign(name, value, cookies, signed)
            if !@secrets.empty? && value.start_with?('s:')
              verified = CookieParserBase.unsign_cookie(value[2..], @secrets)
              signed[name] = verified == false ? false : CookieParserBase.json_cookie(verified)
            else
              cookies[name] = CookieParserBase.json_cookie(value)
            end
          end
        end
      end
    end
  end
end
