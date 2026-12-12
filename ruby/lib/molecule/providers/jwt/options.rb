# frozen_string_literal: true

module Molecule
  module Providers
    # Verification accepts only explicit, supported signature algorithms.
    module JwtOptions
      ALGORITHMS = %w[RS HS ES PS].product(%w[256 384 512]).map(&:join).freeze
      DURATIONS = { 'ms' => 0.001, 's' => 1, 'm' => 60, 'h' => 3600, 'd' => 86_400, 'w' => 604_800,
                    'y' => 31_557_600 }.freeze

      private

      def seconds(value)
        return value if value.is_a?(Numeric) && value.finite?

        parts = /\A(-?\d+(?:\.\d+)?)\s*(ms|[smhdwy])?\z/i.match(value.to_s)
        raise ArgumentError, 'Invalid JWT duration' unless parts

        (parts[1].to_f * DURATIONS.fetch((parts[2] || 'ms').downcase)).floor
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
        if options.key?(:subject) && !nonempty?(options[:subject])
          raise TypeError, 'JWT subject must be a non-empty string.'
        end

        verify_tolerance(options.fetch(:clock_tolerance, 0))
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
        return if Time.now.to_i < issued + seconds(max_age) + tolerance

        raise JWT::ExpiredSignature, 'maxAge exceeded'
      end
    end
  end
end
