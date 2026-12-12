# frozen_string_literal: true

require 'json'
require 'time'
require 'uri'
require_relative '../../http'

module Molecule
  module Providers
    module Amadeus
      # Shared URL, numeric, Retry-After, and ISO-duration helpers for Amadeus bonds.
      module Client
        DEFAULT_TEST_BASE_URL = 'https://test.api.amadeus.com'
        DEFAULT_PRODUCTION_BASE_URL = 'https://api.amadeus.com'
        DURATION_RE = /\APT(?:(\d+)H)?(?:(\d+)M)?\z/
        ISO_DATE_RE = /\A\d{4}-\d{2}-\d{2}\z/

        module_function

        def resolve_base_url(config)
          return config[:baseUrl] unless config[:baseUrl].to_s.empty?

          config[:useProduction] ? DEFAULT_PRODUCTION_BASE_URL : DEFAULT_TEST_BASE_URL
        end

        def env_config
          cfg = {}
          set_env(cfg, :clientId, 'AMADEUS_CLIENT_ID')
          set_env(cfg, :clientSecret, 'AMADEUS_CLIENT_SECRET')
          set_env(cfg, :baseUrl, 'AMADEUS_BASE_URL')
          cfg[:useProduction] = true if ENV.fetch('AMADEUS_USE_PRODUCTION', nil) == 'true'
          cfg
        end

        def set_env(cfg, key, env_key)
          val = ENV.fetch(env_key, nil)
          cfg[key] = val unless val.to_s.empty?
        end

        def parse_number(value)
          num = Float(value)
          (num % 1).zero? ? num.to_i : num
        end

        def parse_optional_number(value)
          return nil if value.nil? || value == '' || value == 'None'
          return parse_numeric_value(value) if value.is_a?(Numeric)

          parse_string_number(value)
        end

        def parse_numeric_value(value)
          value.finite? ? normalize_float(value) : nil
        end

        def parse_string_number(value)
          parsed = Float(value, exception: false)
          parsed&.finite? ? normalize_float(parsed) : nil
        end

        def normalize_float(value)
          return value if value.is_a?(Integer)

          (value % 1).zero? ? value.to_i : value
        end

        def header_value(headers, target)
          return nil unless headers.is_a?(Hash)

          _, value = headers.find { |k, _| k.to_s.downcase == target }
          value
        end

        def parse_retry_after(raw)
          trimmed = raw.to_s.strip
          return nil if trimmed.empty?

          num = Float(trimmed, exception: false)
          return num.floor if num&.finite? && !num.negative?

          parse_http_date(trimmed)
        end

        def parse_http_date(trimmed)
          delta = Time.httpdate(trimmed).to_f - Time.now.to_f
          delta.positive? ? delta.ceil : 0
        rescue ArgumentError
          nil
        end

        def sum_itinerary_durations(itineraries)
          total = itineraries.sum { |itin| duration_minutes(itin[:duration]) }
          format_minutes(total)
        end

        def duration_minutes(raw)
          match = raw.is_a?(String) && DURATION_RE.match(raw)
          return 0 unless match

          (match[1].to_i * 60) + match[2].to_i
        end

        def format_minutes(total)
          return 'PT0M' if total.zero?

          hours, mins = total.divmod(60)
          return "PT#{mins}M" if hours.zero?
          return "PT#{hours}H" if mins.zero?

          "PT#{hours}H#{mins}M"
        end

        def chunk(items, size)
          return [items] if size < 1

          items.each_slice(size).to_a
        end

        def iso_date?(value)
          value.is_a?(String) && ISO_DATE_RE.match?(value)
        end

        def now_ms = (Time.now.to_f * 1000).to_i

        def form_token_body(client_id, client_secret)
          URI.encode_www_form(grant_type: 'client_credentials', client_id:, client_secret:)
        end
      end
    end
  end
end
