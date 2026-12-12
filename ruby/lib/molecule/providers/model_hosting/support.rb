# frozen_string_literal: true

require 'json'
require 'uri'
require_relative '../../http'

module Molecule
  module Providers
    module ModelHosting
      # Shared wire transport and timing helpers for model-hosting bonds.
      module Support
        module_function

        def raw_request(method, url, headers: {}, body: nil, timeout: nil)
          opts = { method:, headers:, body:, redirect: 'manual', responseType: 'text' }
          opts[:timeout] = timeout if timeout
          res = Molecule::HTTP.request(url, **opts)
          { status: res.fetch(:status, 200), ok: true, body: res[:data].to_s }
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          { status: e.response.fetch(:status).to_i, ok: false, body: e.response[:data].to_s }
        end

        def parse_json_object(text)
          parsed = JSON.parse(text.to_s, symbolize_names: true)
          parsed.is_a?(Hash) ? parsed : {}
        rescue JSON::ParserError
          {}
        end

        def http_ok?(url, headers: {}, timeout: 10_000)
          raw_request('GET', url, headers:, timeout:)[:ok]
        rescue StandardError
          false
        end

        def now_ms = (Time.now.to_f * 1000).to_i

        def pause_ms(milliseconds)
          sleep(milliseconds / 1000.0) if milliseconds.positive?
        end

        def encode_component(value) = Molecule::HTTP.encode(value)
      end
    end
  end
end
