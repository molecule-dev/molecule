# frozen_string_literal: true

require_relative 'durations'

module Molecule
  module Providers
    # Verification accepts only explicit, supported signature algorithms.
    module JwtOptions
      ALGORITHMS = %w[RS HS ES PS].product(%w[256 384 512]).map(&:join).freeze
      include Durations

      private

      def signing_key(value)
        return parse_key(value) unless value.nil? || value == ''

        raise ArgumentError, 'JWT private key is required for signing: call sign() from @molecule/api-jwt, ' \
                             'which passes JWT_PRIVATE_KEY, or pass the key as the third argument ' \
                             'of getProvider().sign().'
      end

      def verification_key(value)
        return parse_key(value) unless value.nil? || value == ''

        raise ArgumentError, 'JWT public key is required for verification: call verify() from @molecule/api-jwt, ' \
                             'which passes JWT_PUBLIC_KEY, or pass the key as the third argument ' \
                             'of getProvider().verify().'
      end

      def validate_signing_claims(data, options)
        %w[iat exp nbf].each do |claim|
          next unless data.key?(claim) && !data[claim].is_a?(Numeric)

          raise ArgumentError, %("#{claim}" should be a number of seconds)
        end
        validate_strings(options)
      end

      def validate_strings(options)
        %i[issuer subject jwtid keyid].each do |field|
          raise ArgumentError, %("#{field}" must be a string) unless options.fetch(field, '').is_a?(String)
        end
        value = options.fetch(:audience, '')
        raise ArgumentError, '"audience" must be a string or array' unless value.is_a?(String) || value.is_a?(Array)
      end

      def check_algorithms(values)
        return if values.is_a?(Array) && !values.empty? && values.all? { |alg| ALGORITHMS.include?(alg) }

        raise TypeError, 'JWT algorithms must be a non-empty array of supported signature algorithms.'
      end

      def signing_algorithm(options, header)
        raise TypeError, 'Invalid JWT signing header.' if header.key?('__proto__')

        algorithm = options[:algorithm] || header['alg'] || 'HS256'
        raise TypeError, 'JWT signing requires a supported signature algorithm.' unless ALGORITHMS.include?(algorithm)
        if header.key?('alg') && header['alg'] != algorithm
          raise TypeError, 'JWT header algorithm must match the signing algorithm.'
        end

        algorithm
      end

      def check_claim_options(options)
        raise TypeError, 'Invalid JWT verification options.' if options.key?(:__proto__)

        %i[issuer audience].each do |claim|
          validate_expected(claim, options.fetch(claim)) if options.key?(claim)
        end
        validate_subject(options)
        validate_max_age(options[:max_age]) if options.key?(:max_age)
        verify_tolerance(options.fetch(:clock_tolerance, 0))
      end

      def validate_subject(options)
        return unless options.key?(:subject) && !nonempty?(options[:subject])

        raise TypeError, 'JWT subject must be a non-empty string.'
      end

      def verify_tolerance(tolerance)
        return tolerance if tolerance.is_a?(Numeric) && tolerance.finite? && tolerance >= 0

        raise RangeError, 'JWT clock tolerance must be a finite, non-negative number of seconds.'
      end

      def nonempty?(value) = value.is_a?(String) && !value.strip.empty?

      def validate_expected(claim, expected)
        return if nonempty?(expected) || (expected.is_a?(Array) && !expected.empty? && expected.all? do |v|
          nonempty?(v)
        end)

        raise TypeError, "JWT #{claim} must be a non-empty string or array of non-empty strings."
      end

      def verify_age(claims, max_age, tolerance)
        return if max_age.nil?

        issued = claims['iat']
        raise JWT::DecodeError, 'iat required when maxAge is specified' unless issued.is_a?(Numeric)
        return if Time.now.to_i < issued + seconds(max_age, 'maxAge') + tolerance

        raise JWT::ExpiredSignature, 'maxAge exceeded'
      end
    end
  end
end
