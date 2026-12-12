# frozen_string_literal: true

require 'jwt'
require 'openssl'
require 'securerandom'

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
      return configure_rsa(private_key) if private_key

      raise ArgumentError, 'HS256 requires a 256-bit secret' if secret.to_s.bytesize < 32

      @signer = @verifier = secret
      @algorithm = 'HS256'
    end

    def configure_rsa(private_key)
      @signer = OpenSSL::PKey::RSA.new(private_key.gsub('\n', "\n"))
      unless @signer.private? && @signer.n.num_bits >= 2048
        raise ArgumentError,
              'RS256 requires a 2048-bit RSA private key'
      end

      @verifier = @signer.public_key
      @algorithm = 'RS256'
    end

    private :configure_keys, :configure_rsa

    def issue(user_id, device_id, session_id: SecureRandom.uuid)
      now = Time.now.to_i
      claims = { id: session_id, userId: user_id, deviceId: device_id, iat: now, exp: now + lifetime }
      JWT.encode(claims, @signer, @algorithm)
    end

    def verify(token)
      claims = JWT.decode(token, @verifier, true, algorithm: @algorithm,
                                                  required_claims: %w[exp iat userId deviceId]).first
      return unless claims['iat'].is_a?(Numeric) && claims['exp'].is_a?(Numeric)
      return unless %w[userId deviceId].all? { |key| claims[key].is_a?(String) && !claims[key].empty? }

      claims
    rescue JWT::DecodeError
      nil
    end
  end
end
