# frozen_string_literal: true

require 'securerandom'
require_relative '../http'

module Molecule
  module Providers
    module Media
      # Preserve part order, repeated field names and binary file data.
      class Form
        def initialize
          @boundary = "----Molecule#{SecureRandom.hex(16)}"
          @body = +''.b
        end

        def add(key, data, filename: nil, type: 'application/octet-stream')
          disposition = %(Content-Disposition: form-data; name="#{escape(key)}")
          disposition += %(; filename="#{escape(filename)}"\r\nContent-Type: #{type}) if filename
          @body << "--#{@boundary}\r\n#{disposition}\r\n\r\n".b << data.to_s.b << "\r\n"
        end

        def content_type = "multipart/form-data; boundary=#{@boundary}"
        def encode = @body + "--#{@boundary}--\r\n"

        private

        def escape(value)
          value.to_s.gsub(/[\r\n"]/) { |char| format('%%%02X', char.ord) }
        end
      end

      # Retry only transient status codes. Never forward a key through redirects.
      class Service
        def initialize(sleeper: ->(seconds) { sleep(seconds) }, **config)
          @config = config
          @sleeper = sleeper
          @key = config.fetch(:apiKey) { ENV.fetch("#{self.class::PREFIX}_API_KEY", '') }
          @url = config[:baseUrl] || ENV["#{self.class::PREFIX}_BASE_URL"] || self.class::URL
        end

        private

        def call_api(path, body: nil, &stream)
          (retries + 1).times do |attempt|
            response = exchange(path, body, stream)
            status = response.fetch(:status)
            return response if (200..299).cover?(status)

            failed(response) unless attempt < retries && self.class::RETRY.include?(status)
            delay = response.dig(:headers, 'retry-after')
            @sleeper.call(retry_delay(delay, attempt))
          end
        end

        def request_timeout = 120_000
        def retries = 3
        def retry_delay(delay, attempt) = delay.to_s.empty? ? 2**attempt : delay.to_i.clamp(0, 60)

        def exchange(path, body, stream)
          options = { responseType: 'text', headers: headers(body), redirect: 'manual', timeout: request_timeout }
          options[:response_limits] = { success: 128 << 20, error: 64 << 10, on_chunk: stream }
          return Molecule::HTTP.get(@url + path, **options) unless body

          Molecule::HTTP.post(@url + path, body.is_a?(Form) ? body.encode : body, **options)
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          e.response
        end

        def failed(response)
          detail = error_detail(response[:data].to_s)
          detail = "HTTP #{response[:status]}" if detail.to_s.empty?
          detail = detail.gsub(@key, '[redacted]') unless @key.empty?
          raise "#{self.class::LABEL} API error: #{detail}"
        end

        def error_detail(text)
          payload = JSON.parse(text)
          section = payload[self.class::ERROR_FIELD] if payload.is_a?(Hash)
          section['message'] if section.is_a?(Hash)
        rescue JSON::ParserError
          text if text.length < 200
        end
      end
    end
  end
end
