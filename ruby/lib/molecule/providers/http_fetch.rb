# frozen_string_literal: true

require_relative '../http'

module Molecule
  module Providers
    # Fetch preserves request options, uses form encoding and rejects malformed JSON.
    class HttpFetch < Molecule::HTTP::Client
      private

      def duration_for(options) = options[:signal] ? 0 : super

      def timeout_error(_options, _metadata)
        raise Molecule::HTTP::AbortError
      end

      def request_info(full, options) = { url: full, **options }

      def query(params) = URI.encode_www_form(params)

      def serialize(body, headers)
        headers['content-type'] ||= 'application/json'
        return body if body.nil? || body.is_a?(String)

        JSON.generate(body)
      end

      def parse(body, type)
        case type
        when 'text' then body.force_encoding('UTF-8')
        when 'blob', 'arraybuffer', 'arrayBuffer' then body.b
        else JSON.parse(body, symbolize_names: true) unless body.empty?
        end
      end
    end
  end
end
