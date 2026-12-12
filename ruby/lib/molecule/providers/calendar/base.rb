# frozen_string_literal: true

require 'time'
require 'uri'
require_relative '../../http'
require_relative '../../logger'

module Molecule
  module Providers
    module Calendar
      # Computes merged busy blocks and free slots inside an ISO 8601 window.
      module FreeSlots
        DATE_ONLY = /\A\d{4}-\d{2}-\d{2}\z/

        module_function

        def compute(busy_blocks, window_start, window_end, duration_minutes)
          start_ms = parse_ms(window_start)
          end_ms = parse_ms(window_end)
          duration_ms = duration_to_ms(duration_minutes)
          return [] if start_ms.nil? || end_ms.nil? || end_ms <= start_ms || duration_ms.nil?

          merged = merge_blocks(normalize_blocks(busy_blocks, start_ms, end_ms))
          extract_gaps(merged, start_ms, end_ms, duration_ms)
        end

        def parse_ms(value)
          return nil unless value.is_a?(String) && !value.empty?

          time = DATE_ONLY.match?(value) ? Time.iso8601("#{value}T00:00:00Z") : Time.parse(value)
          (time.to_r * 1000).to_i
        rescue ArgumentError
          nil
        end

        def duration_to_ms(minutes)
          return nil unless minutes.is_a?(Numeric) && minutes.finite? && minutes.positive?

          (minutes * 60_000).to_i
        end

        def iso(millis) = Time.at(Rational(millis, 1000)).utc.iso8601(3)

        def normalize_blocks(blocks, window_start, window_end)
          blocks.filter_map { |block| clamp_block(block, window_start, window_end) }
                .sort_by { |block| block[:start] }
        end

        def clamp_block(block, window_start, window_end)
          s = parse_ms(block[:start])
          e = parse_ms(block[:end])
          return nil if s.nil? || e.nil? || e <= s

          clamped_start = [s, window_start].max
          clamped_end = [e, window_end].min
          return nil unless clamped_end > clamped_start

          { start: clamped_start, end: clamped_end }
        end

        def merge_blocks(sorted)
          sorted.each_with_object([]) do |block, merged|
            last = merged.last
            if last && block[:start] <= last[:end]
              last[:end] = [last[:end], block[:end]].max
            else
              merged << block.dup
            end
          end
        end

        def extract_gaps(merged, window_start, window_end, duration_ms)
          slots = []
          cursor = window_start
          merged.each do |block|
            slots << { start: iso(cursor), end: iso(block[:start]) } if block[:start] - cursor >= duration_ms
            cursor = [cursor, block[:end]].max
          end
          slots << { start: iso(cursor), end: iso(window_end) } if window_end - cursor >= duration_ms
          slots
        end
      end

      # Shared OAuth token refresh, 401 retry, and sanitized error handling for calendar providers.
      class Base
        def self.compute_free_slots(busy_blocks, window_start, window_end, duration_minutes)
          FreeSlots.compute(busy_blocks, window_start, window_end, duration_minutes)
        end

        def initialize(env: ENV, now: -> { (Time.now.to_f * 1000).to_i }, **options)
          @env = env
          @now = now
          @options = options
          @api_base_url = options[:apiBaseUrl] || self.class::DEFAULT_API_BASE_URL
          @token_url = options[:tokenUrl] || self.class::DEFAULT_TOKEN_URL
          @timeout_ms = options[:timeoutMs] || self.class::DEFAULT_TIMEOUT_MS
        end

        private

        def encode_segment(id) = URI.encode_uri_component(id.to_s)

        def sanitize_error(scope, error)
          parts = ["#{self.class::LABEL} #{scope} failed"]
          status = response_status(error)
          parts << "status=#{status}" unless status.nil?
          code = error.code if error.respond_to?(:code)
          parts << "code=#{code}" if code && !code.to_s.empty?
          RuntimeError.new(parts.join(' '))
        end

        def response_status(error)
          response = error.response if error.respond_to?(:response)
          response[:status] if response.is_a?(Hash)
        end

        def unauthorized?(error) = response_status(error) == 401

        def authed_options(access_token, extra = {})
          headers = { 'accept' => 'application/json' }
          extra[:headers]&.each { |key, value| headers[key.to_s] = value }
          headers['authorization'] = "Bearer #{access_token}"
          extra.merge(headers:, timeout: extra[:timeout] || @timeout_ms)
        end

        def with_auth(scope, credentials, &)
          active, refreshed = prepare_credentials(credentials)
          execute_with_retry(scope, credentials, active, refreshed, &)
        end

        def prepare_credentials(credentials)
          expires_at = credentials[:expiresAt]
          return [credentials, false] unless expires_at.is_a?(Numeric) && expires_at <= @now.call

          [refresh_access_token(credentials[:refreshToken]), true]
        end

        def execute_with_retry(scope, original, active, refreshed, &call)
          response = call.call(active[:accessToken])
          { data: response[:data], credentials: refreshed ? active : nil }
        rescue StandardError => e
          raise log_and_sanitize(scope, e), cause: nil if !unauthorized?(e) || refreshed

          retry_after_refresh(scope, original, &call)
        end

        def retry_after_refresh(scope, original)
          fresh = refresh_access_token(original[:refreshToken])
          response = yield(fresh[:accessToken])
          { data: response[:data], credentials: fresh }
        rescue StandardError => e
          if e.message.start_with?("#{self.class::LABEL} bond is missing ")
            Molecule::Logger.error("#{self.class::LABEL} #{scope} failed", e)
            raise
          end

          raise log_and_sanitize(scope, e), cause: nil
        end

        def log_and_sanitize(scope, error)
          sanitized = sanitize_error(scope, error)
          Molecule::Logger.error("#{self.class::LABEL} #{scope} failed", sanitized)
          sanitized
        end

        def require_credential(option_key, env_name)
          value = @options.key?(option_key) ? @options[option_key] : @env[env_name]
          return value if value.is_a?(String) && !value.empty?

          raise "#{self.class::LABEL} bond is missing #{env_name} (or #{option_key} option)."
        end
      end
    end
  end
end
