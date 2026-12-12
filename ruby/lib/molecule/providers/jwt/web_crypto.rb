# frozen_string_literal: true

require 'jwt'

module Molecule
  module Providers
    # A self-contained HS256 signer with mandatory issued-at, expiry and JWT type.
    class WebCryptoJwt
      def initialize(secret:, expires_in_seconds: 604_800)
        raise ArgumentError, 'JWT signing requires a secret of at least 32 bytes.' if secret.bytesize < 32
        unless expires_in_seconds.is_a?(Integer) && expires_in_seconds.between?(1, (2**53) - 1)
          raise ArgumentError, 'JWT lifetime must be a positive integer in seconds.'
        end

        @secret = secret
        @lifetime = expires_in_seconds
      end

      def sign_async(payload)
        now = Time.now.to_i
        data = payload.transform_keys(&:to_s).merge('iat' => now, 'exp' => now + @lifetime)
        JWT.encode(data, @secret, 'HS256', { typ: 'JWT' })
      end

      def verify_async(token)
        claims, header = JWT.decode(token, @secret, true, algorithm: 'HS256', required_claims: %w[iat exp])
        type = header['typ'].to_s.downcase
        raise JWT::DecodeError, 'Unexpected token type' unless %w[jwt application/jwt].include?(type)
        raise JWT::DecodeError, 'Invalid dates' unless claims['iat'].is_a?(Numeric) && claims['exp'].is_a?(Numeric)

        claims
      end

      def decode(token)
        JWT.decode(token, nil, false).first
      rescue JWT::DecodeError
        nil
      end
    end
  end
end
