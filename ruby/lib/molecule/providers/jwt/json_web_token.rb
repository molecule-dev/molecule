# frozen_string_literal: true

require 'jwt'
require 'openssl'
require_relative 'options'

module Molecule
  module Providers
    # Algorithm choice is constrained by both the caller's allowlist and the key family.
    class JsonWebToken
      include JwtOptions

      CLAIMS = { audience: 'aud', issuer: 'iss', subject: 'sub', jwtid: 'jti' }.freeze

      def sign(payload, options = {}, private_key = nil)
        opts = normalize_options(options)
        key = signing_key(private_key)
        header = build_header(opts)
        algorithm = signing_algorithm(opts, header)
        check_key(key, algorithm)
        JWT.encode(build_claims(payload, opts), key, algorithm, { 'typ' => 'JWT' }.merge(header))
      end

      def verify(token, options = {}, public_key = nil)
        opts = normalize_options(options)
        key = verification_key(public_key)
        algorithms = opts.fetch(:algorithms) { supported(key) }
        check_algorithms(algorithms)
        tolerance = check_claim_options(opts)
        allowed = algorithms & supported(key)
        raise JWT::IncorrectAlgorithm, 'invalid algorithm' if allowed.empty?

        payload, header = JWT.decode(token, key, true, algorithms: allowed, leeway: tolerance)
        check_claims(payload, opts, tolerance)
        result(token, payload, header, opts)
      end

      def decode(token, options = {})
        opts = normalize_options(options)
        payload, header = JWT.decode(token, nil, false)
        result(token, payload, header, opts)
      rescue JWT::DecodeError
        nil
      end

      private

      def result(token, payload, header, options)
        return payload unless options[:complete]

        { header:, payload:, signature: token.split('.', -1).last }
      end

      def parse_key(key)
        return key if key.is_a?(OpenSSL::PKey::PKey)
        raise ArgumentError, 'JWT key required' unless key.is_a?(String) && !key.empty?

        key.include?('-----BEGIN ') ? OpenSSL::PKey.read(key) : key
      end

      def supported(key)
        case key
        when OpenSSL::PKey::RSA then ALGORITHMS.grep(/\A[RP]S/)
        when OpenSSL::PKey::EC then ALGORITHMS.grep(/\AES/)
        when String then ALGORITHMS.grep(/\AHS/)
        else []
        end
      end

      def check_key(key, algorithm)
        raise JWT::IncorrectAlgorithm, 'invalid algorithm' unless supported(key).include?(algorithm)
        return unless key.is_a?(OpenSSL::PKey::RSA) && key.n.num_bits < 2048

        raise ArgumentError, "secretOrPrivateKey has a minimum key size of 2048 bits for #{algorithm}"
      end

      def build_claims(payload, options)
        data = payload.transform_keys(&:to_s)
        validate_signing_claims(data, options)
        data['iat'] = Time.now.to_i if !data.key?('iat') || data['iat'].nil? || data['iat'].zero?
        add_dates(data, options)
        add_claims(data, options)
      end

      def add_claims(data, options)
        CLAIMS.each do |name, claim|
          next unless options.key?(name)

          if data.key?(claim)
            raise ArgumentError, %(Bad "options.#{name}" option. The payload already has an "#{claim}" property.)
          end

          data[claim] = options.fetch(name)
        end
        data
      end

      def add_dates(data, options)
        { expires_in: 'exp', not_before: 'nbf' }.each do |name, claim|
          next unless options.key?(name)

          field = name == :expires_in ? 'expiresIn' : 'notBefore'
          if data.key?(claim)
            raise ArgumentError, %(Bad "options.#{field}" option the payload already has an "#{claim}" property.)
          end

          validate_timestamp(options[name], field)

          data[claim] = data.fetch('iat') + seconds(options.fetch(name), field)
        end
      end

      def matches_claim?(name, actual, expected)
        return Array(expected).intersect?(Array(actual)) if name == :audience

        actual.is_a?(String) && Array(expected).include?(actual)
      end

      def validate_dates(payload)
        %w[exp nbf].each do |claim|
          raise JWT::DecodeError, "invalid #{claim} value" if payload.key?(claim) && !payload[claim].is_a?(Numeric)
        end
      end

      def check_claims(payload, options, tolerance)
        validate_dates(payload)
        CLAIMS.each do |name, claim|
          next unless options.key?(name)
          next if matches_claim?(name, payload[claim], options.fetch(name))

          expected = Array(options[name]).join(name == :audience ? ' or ' : ',')
          raise JWT::DecodeError, "jwt #{name} invalid. expected: #{expected}"
        end
        verify_age(payload, options[:max_age], tolerance)
      end
    end
  end
end
