# frozen_string_literal: true

require 'jwt'
require 'openssl'

module Molecule
  # Verification always uses the configured algorithm, never a choice from a token.
  class Tokens
    attr_reader :lifetime

    def initialize(secret: nil, private_key: nil, lifetime: 604_800)
      @lifetime = Integer(lifetime)
      raise ArgumentError unless @lifetime.positive?

      configure_keys(secret, private_key)
    end

    def configure_keys(secret, private_key)
      if private_key
        @signer = OpenSSL::PKey::RSA.new(private_key)
        @verifier = @signer.public_key
        @algorithm = 'RS256'
      else
        raise ArgumentError, 'HS256 requires a 256-bit secret' if secret.to_s.bytesize < 32

        @signer = @verifier = secret
        @algorithm = 'HS256'
      end
    end

    private :configure_keys

    def issue(user_id, device_id)
      now = Time.now.to_i
      claims = { userId: user_id, deviceId: device_id, iat: now, exp: now + lifetime }
      JWT.encode(claims, @signer, @algorithm)
    end

    def verify(token)
      JWT.decode(token, @verifier, true, algorithm: @algorithm,
                                         required_claims: %w[exp iat userId deviceId]).first
    rescue JWT::DecodeError
      nil
    end
  end
end
