# frozen_string_literal: true

require 'net/http'
require 'json'
require 'uri'

module Molecule
  module Providers
    # Keep upstream response bodies and credential-bearing headers out of exceptions.
    class HTTP
      # Only expose status and host when the upstream refuses a request.
      class ResponseError < StandardError
        attr_reader :status

        def initialize(message, status: nil)
          @status = status
          super(message)
        end
      end

      def call(method, url, headers: {}, json: nil, form: nil)
        uri = URI(url)
        raise ArgumentError, 'HTTPS required' unless uri.is_a?(URI::HTTPS)

        request = Net::HTTP.const_get(method.capitalize).new(uri, headers)
        request.set_form_data(form) if form
        if json
          request.content_type = 'application/json'
          request.body = JSON.generate(json)
        end
        execute(uri, request)
      end

      private

      def execute(uri, request)
        options = { use_ssl: true, open_timeout: 5, read_timeout: 15, write_timeout: 15 }
        response = Net::HTTP.start(uri.host, uri.port, **options) { |http| http.request(request) }
        return response if response.is_a?(Net::HTTPSuccess)

        raise ResponseError.new("#{uri.host} returned HTTP #{response.code}", status: response.code.to_i)
      end
    end
  end
end
