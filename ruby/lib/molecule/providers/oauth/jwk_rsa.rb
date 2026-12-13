# frozen_string_literal: true

require 'base64'
require 'json'
require 'openssl'
require 'uri'
require_relative 'base'

module Molecule
  module Providers
    module OAuth
      # A key request already reported at the provider's JWKS boundary.
      class SigningKeyRequestError < Error; end

      # Shared JWK-to-RSA conversion, JOSE segment decoding, and error redaction helpers.
      module JwkRsa
        B64URL = /\A[A-Za-z0-9_-]+\z/

        module_function

        def field(hash, key) = hash[key] || hash[key.to_s]
        def present(value) = value.is_a?(String) && !value.empty? ? value : nil
        def finite_number?(value) = value.is_a?(Numeric) && value.finite?

        def base64url_decode(input)
          raise Error, 'Invalid JWT segment' unless input.is_a?(String) && B64URL.match?(input)

          Base64.urlsafe_decode64(input)
        end

        def decode_jose_segment(segment)
          parsed = JSON.parse(base64url_decode(segment).force_encoding('UTF-8'))
          raise Error, 'Invalid JWT segment' unless parsed.is_a?(Hash)

          parsed
        rescue JSON::ParserError
          raise Error, 'Invalid JWT segment'
        end

        def rsa_jwk?(jwk)
          return false unless jwk.is_a?(Hash) && field(jwk, :kty) == 'RSA'

          alg = field(jwk, :alg)
          use = field(jwk, :use)
          (alg.nil? || alg == 'RS256') && (use.nil? || use == 'sig')
        end

        def rsa_asn1(jwk)
          modulus = OpenSSL::BN.new(base64url_decode(field(jwk, :n)), 2)
          exponent = OpenSSL::BN.new(base64url_decode(field(jwk, :e)), 2)
          OpenSSL::ASN1::Sequence.new([OpenSSL::ASN1::Integer.new(modulus), OpenSSL::ASN1::Integer.new(exponent)])
        end

        def public_key(jwk)
          alg = OpenSSL::ASN1::Sequence.new([OpenSSL::ASN1::ObjectId.new('rsaEncryption'),
                                             OpenSSL::ASN1::Null.new(nil)])
          spki = OpenSSL::ASN1::Sequence.new([alg, OpenSSL::ASN1::BitString.new(rsa_asn1(jwk).to_der)])
          OpenSSL::PKey.read(spki.to_der)
        end

        def jwk_to_pem(jwk) = public_key(jwk).public_to_pem

        def sanitize_error(error, secrets)
          message = error.is_a?(Exception) ? error.message : error.to_s
          redacted = sanitize_message(message, secrets)
          Error.new(redacted, error_status(error))
        end

        def sanitize_message(message, secrets)
          values = expanded_secrets(secrets)
          marker = values.any? { |value| '[REDACTED]'.include?(value) } ? '' : '[REDACTED]'
          values.reduce(message.to_s) { |text, value| text.gsub(value, marker) }
        end

        def expanded_secrets(secrets)
          raw = secrets.grep(String).reject(&:empty?)
          raw.flat_map { |value| [value, URI.encode_www_form_component(value)] }.uniq.sort_by(&:size).reverse
        end

        def error_status(error)
          response = error.response if error.respond_to?(:response)
          status = response[:status] if response.is_a?(Hash)
          status if status.is_a?(Numeric)
        end

        def form_encode_present(record)
          pairs = record.filter_map { |key, value| [key.to_s, value] if present(value) }
          URI.encode_www_form(pairs)
        end
      end
    end
  end
end
