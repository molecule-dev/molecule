# frozen_string_literal: true

require 'base64'
require 'json'
require 'openssl'
require 'time'
require_relative '../../secrets'

module Molecule
  module Providers
    module EmailsInbound
      # Shared header, timestamp, and parsing helpers for inbound-email bonds.
      module Support
        DEFAULT_REPLAY_WINDOW_SECONDS = 300

        private

        def field(hash, key)
          return unless hash.is_a?(Hash)

          hash.key?(key) ? hash[key] : hash[key.to_s]
        end

        def coalesce(*values)
          values.find { |value| !value.nil? }
        end

        def present?(value)
          !value.nil? && !value.to_s.empty?
        end

        def header_to_string(value)
          return if value.nil?

          value.is_a?(Array) ? value.join(', ') : value.to_s
        end

        def header_value(headers, name)
          return unless headers.is_a?(Hash)

          target = name.downcase
          key = headers.each_key.find { |header| header.to_s.downcase == target }
          key ? header_to_string(headers[key]) : nil
        end

        def unwrap_message_id(value)
          return unless value.is_a?(String)

          trimmed = value.strip
          return if trimmed.empty?

          trimmed.sub(/\A</, '').sub(/>\z/, '')
        end

        def split_references(value)
          return [] unless value.is_a?(String) && !value.empty?

          value.split(/\s+/).reject(&:empty?)
        end

        def parse_json_body(body)
          return JSON.parse(body) if body.is_a?(String)

          body
        end

        def replay_window_seconds(env_key)
          raw = ENV.fetch(env_key, nil)
          return DEFAULT_REPLAY_WINDOW_SECONDS unless present?(raw) && /\A\s*[+-]?\d+/.match?(raw)

          parsed = raw.to_i
          parsed.positive? ? parsed : DEFAULT_REPLAY_WINDOW_SECONDS
        end
      end
    end
  end
end
