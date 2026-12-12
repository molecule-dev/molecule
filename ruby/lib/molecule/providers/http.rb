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

        def sandbox? = @sandbox

        def initialize(message, status: nil, sandbox: false)
          @sandbox = sandbox
          @status = status
          super(message)
        end
      end

      def call(method, url, headers: {}, **options)
        uri = URI(url)
        raise ArgumentError, 'HTTPS required' unless uri.is_a?(URI::HTTPS)

        request = Net::HTTP.const_get(method.capitalize).new(uri, headers)
        encode(request, options)
        execute(uri, request, options[:timeout])
      end

      private

      def encode(request, options)
        form, json = options.values_at(:form, :json)
        request.set_form(form, 'multipart/form-data') if form.is_a?(Array)
        request.set_form_data(form) if form.is_a?(Hash)
        return unless json

        request.content_type = 'application/json'
        request.body = JSON.generate(json)
      end

      def execute(uri, request, timeout)
        options = { use_ssl: true, open_timeout: 5, read_timeout: 15, write_timeout: 15 }
        options.merge!(open_timeout: timeout, read_timeout: timeout, write_timeout: timeout) if timeout
        response = Net::HTTP.start(uri.host, uri.port, **options) { |http| http.request(request) }
        return response if response.is_a?(Net::HTTPSuccess)

        sandbox = response.code == '403' && response.body.to_s.match?(/sandbox/i)
        raise ResponseError.new("#{uri.host} returned HTTP #{response.code}", status: response.code.to_i, sandbox:)
      end
    end
  end
end
