# frozen_string_literal: true

require 'base64'
require 'json'
require 'time'
require 'uri'
require_relative '../../http'

module Molecule
  module Providers
    module Shipping
      # Shared address, location, and authenticated HTTP helpers for shipping bonds.
      module Base
        ADDRESS_KEYS = %i[name company street1 street2 city state country phone email].freeze

        module_function

        def map_address(address)
          out = {}
          ADDRESS_KEYS.each do |key|
            out[:zip] = address[:postalCode] if key == :country && !address[:postalCode].nil?
            out[key] = address[key] unless address[key].nil?
          end
          out
        end

        def format_location(loc)
          return nil unless loc.is_a?(Hash)

          parts = %i[city state country].filter_map { |key| loc[key] unless loc[key].to_s.empty? }
          parts.empty? ? nil : parts.join(', ')
        end

        def normalize_num(value)
          return value if value.is_a?(Integer)

          (value % 1).zero? ? value.to_i : value
        end

        def parse_timestamp(raw)
          raw.to_s.empty? ? Time.at(0).utc : Time.parse(raw).utc
        end

        def parse_json_body(text, label, sanitizer)
          return {} if text.nil? || text.empty?

          JSON.parse(text, symbolize_names: true)
        rescue JSON::ParserError => e
          raise "#{label} returned invalid JSON: #{sanitizer.call(e.message)}"
        end

        def execute_request(url, method:, headers:, body:, label:)
          req_headers = headers.dup
          req_headers['Content-Type'] = 'application/json' unless body.nil?
          res = Molecule::HTTP.request(url, method:, headers: req_headers, body:, responseType: 'text')
          res.fetch(:data).to_s
        rescue Molecule::HTTP::Error => e
          raise_http_error(e, label)
        rescue StandardError => e
          raise NetworkFailure.new(label, e.message)
        end

        def raise_http_error(error, label)
          if error.response
            status = error.response.fetch(:status)
            raw = error.response[:data].to_s
            detail = raw.empty? ? "HTTP #{status}" : raw
            raise HttpFailure.new(status, detail)
          end

          raise NetworkFailure.new(label, error.message)
        end

        # Internal wrapper carrying raw upstream status and body before provider sanitization.
        class HttpFailure < StandardError
          attr_reader :status, :detail

          def initialize(status, detail)
            @status = status
            @detail = detail
            super(detail)
          end
        end

        # Internal wrapper carrying raw transport failure before provider sanitization.
        class NetworkFailure < StandardError
          attr_reader :label

          def initialize(label, message)
            @label = label
            super(message)
          end
        end
      end
    end
  end
end
