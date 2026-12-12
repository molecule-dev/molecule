# frozen_string_literal: true

require 'base64'
require 'rotp'
require 'rqrcode'
require 'uri'

module Molecule
  module Providers
    # Return the matched time step so the caller can persist it atomically with login.
    class Totp
      MAX_TOLERANCE = 2940
      MAX_SECRET = 64

      def initialize(clock: -> { Time.now.to_i })
        @clock = clock
      end

      def generate_secret = ROTP::Base32.random(20)

      def get_urls(params)
        issuer = escape(params.fetch(:service))
        label = escape(params.fetch(:username))
        key = "otpauth://totp/#{issuer}:#{label}?secret=#{escape(params.fetch(:secret))}&issuer=#{issuer}"
        png = RQRCode::QRCode.new(key, level: :m).as_png(module_px_size: 6, border_modules: 4)
        { keyUrl: key, QRImageUrl: "data:image/png;base64,#{Base64.strict_encode64(png.to_s)}" }
      end

      def verify(params)
        token = params[:token]
        token = token.gsub(/[[:space:]]/, '') if token.is_a?(String)
        return { valid: false, reason: 'format' } unless token.is_a?(String) && token.match?(/\A\d{6}\z/)

        matched = check(token, params)
        return { valid: false } unless matched

        result(matched.div(30), params[:afterTimeStep])
      end

      private

      def escape(value)
        URI::DEFAULT_PARSER.escape(value, /[^a-zA-Z0-9_.!~*'()-]/)
      end

      def result(step, cursor)
        if cursor.is_a?(Numeric) && cursor >= 0 && cursor.finite? && cursor == cursor.to_i && step <= cursor
          return { valid: false, reason: 'replay' }
        end

        { valid: true, timeStep: step }
      end

      def check(token, params)
        secret = params[:secret]
        validate_secret(secret)
        behind, ahead = tolerance(params[:epochTolerance] || [60, 30])
        ROTP::TOTP.new(secret).verify(token, drift_behind: behind, drift_ahead: ahead, at: @clock.call)
      end

      def tolerance(values)
        raise ArgumentError, 'Epoch tolerance values must be safe integers' unless values.all?(Integer)
        raise ArgumentError, 'Epoch tolerance cannot contain negative values' if values.any?(&:negative?)

        maximum = values.sum
        if maximum > MAX_TOLERANCE
          raise ArgumentError, "Epoch tolerance must not exceed 2940 seconds, got #{maximum}. " \
                               'Large tolerances can cause performance issues.'
        end
        values
      end

      def validate_secret(secret)
        corrupt('is missing') if secret.to_s.empty?
        corrupt('is not valid base32') unless secret.match?(/\A[A-Z2-7]+=*\z/i)
        bytes = ROTP::Base32.decode(secret).bytesize
        corrupt('is too short (minimum 10 bytes / 16 base32 characters)') if bytes < 10
        corrupt('exceeds the maximum supported length') if bytes > MAX_SECRET
      end

      def corrupt(problem)
        raise ArgumentError, "Stored 2FA secret #{problem} — the record is corrupted; re-run setup."
      end
    end
  end
end
