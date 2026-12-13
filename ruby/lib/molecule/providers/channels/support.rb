# frozen_string_literal: true

require 'json'
require 'openssl'
require 'time'
require_relative '../../http'

module Molecule
  module Providers
    module Channels
      # Shared header lookup, constant-time comparison, and JSON transport for channel bonds.
      module Support
        private

        def lookup_header(headers, name)
          return headers[name] if headers.key?(name)

          key = headers.each_key.find { |header| header.to_s.downcase == name }
          key ? headers[key] : nil
        end

        def secure_equal?(left, right)
          left_bytes = left.to_s.b
          right_bytes = right.to_s.b
          left_bytes.bytesize == right_bytes.bytesize && OpenSSL.fixed_length_secure_compare(left_bytes, right_bytes)
        end

        def field(hash, key)
          return unless hash.is_a?(Hash)

          hash.key?(key) ? hash[key] : hash[key.to_s]
        end

        def dig_field(hash, *keys)
          keys.reduce(hash) { |current, key| field(current, key) }
        end

        def coalesce(*values)
          values.find { |value| !value.nil? }
        end

        def config_value(config, keys, env_key: nil, default: nil)
          found = keys.find { |key| config.key?(key) && !config[key].nil? }
          return config[found] if found

          env_value = env_key ? ENV.fetch(env_key, nil) : nil
          env_value.nil? ? default : env_value
        end

        def present?(value)
          !value.nil? && !value.to_s.empty?
        end

        def post_json(url, body, headers:)
          response = perform_post(url, body, headers)
          parse_json_object(response[:data].to_s)
        end

        def perform_post(url, body, headers)
          Molecule::HTTP.post(url, body, headers:, timeout: @timeout_ms, redirect: 'manual', responseType: 'text')
        rescue Molecule::HTTP::Error => e
          raise "#{self.class::LABEL} channel request returned HTTP #{e.response[:status]}.", cause: nil if e.response

          raise "#{self.class::LABEL} channel request failed (#{error_type_name(e)}).", cause: nil
        rescue StandardError => e
          raise "#{self.class::LABEL} channel request failed (#{error_type_name(e)}).", cause: nil
        end

        def parse_json_object(raw)
          parsed = JSON.parse(raw, symbolize_names: true)
          raise TypeError, "#{self.class::LABEL} channel returned an invalid response." unless parsed.is_a?(Hash)

          parsed
        rescue JSON::ParserError
          raise "#{self.class::LABEL} channel returned invalid JSON.", cause: nil
        end

        def error_type_name(error)
          return 'AbortError' if error.is_a?(Molecule::HTTP::Error) && error.timeout?
          return 'Error' if error.instance_of?(RuntimeError)

          error.class.name.split('::').last
        end

        def time_from_ms_float(seconds)
          Time.at(Rational((seconds * 1000).truncate, 1000)).utc
        end
      end
    end
  end
end
