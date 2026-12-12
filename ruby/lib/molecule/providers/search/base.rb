# frozen_string_literal: true

require 'net/http'
require 'json'
require 'securerandom'

module Molecule
  module Providers
    module Search
      # Shared validation, timing and safe rendering for search adapters.
      module Results
        def search(index, query)
          page = query.fetch(:page, 1)
          size = query.fetch(:perPage, 20)
          validate(page, size)
          marker = SecureRandom.hex(16) if query[:highlight]
          start = clock
          data = execute(index, query, page, size, marker)
          data.merge(page:, perPage: size, processingTimeMs: clock - start)
        end

        private

        def clock = Process.clock_gettime(Process::CLOCK_MONOTONIC, :millisecond)

        def validate(page, size)
          return if page.is_a?(Integer) && size.is_a?(Integer) && page.positive? && !size.negative?

          raise RangeError, 'Invalid search page or perPage'
        end

        def highlight(text, marker)
          text.gsub('&', '&amp;').gsub('<', '&lt;').gsub('>', '&gt;')
              .gsub("#{marker}[", '<em>').gsub("#{marker}]", '</em>')
        end
      end

      # Search transport does not follow redirects or expose API keys in exceptions.
      class Base
        include Results

        # Preserve status and service error code without logging the response body.
        class RequestError < StandardError
          attr_reader :status, :code

          def initialize(response)
            @status = response.code.to_i
            @code = JSON.parse(response.body)['code'] if response.body&.start_with?('{')
            super("Search service returned HTTP #{@status}")
          end
        end

        def initialize(url, headers)
          @url = url.chomp('/')
          @headers = headers
        end

        private

        def filters(query, service)
          query.fetch(:filters, {}).map do |field, value|
            raise ArgumentError, "Invalid #{service} filter field" unless /\A[\p{L}\p{N}_.-]+\z/.match?(field.to_s)

            yield field, value
          end
        end

        def sort(query) = Array(query[:sort]).map { |item| "#{item[:field]}:#{item[:direction]}" }
        def escape(value) = URI.encode_www_form_component(value).gsub('+', '%20')

        def request(method, path, body = nil)
          url = URI(@url + path)
          req = Net::HTTP.const_get(method.capitalize).new(url, @headers)
          req.content_type = body.is_a?(String) ? 'text/plain' : 'application/json'
          req.body = body.is_a?(String) ? body : JSON.generate(body) if body
          decode(execute_http(url, req), body)
        end

        def decode(response, body)
          return response.lines.map { |line| JSON.parse(line) } if body.is_a?(String)

          JSON.parse(response) unless response.empty?
        end

        def execute_http(url, req)
          opts = { use_ssl: url.scheme == 'https', open_timeout: 5, read_timeout: 30 }
          response = Net::HTTP.start(url.host, url.port, **opts) { |http| http.request(req) }
          raise RequestError, response unless response.is_a?(Net::HTTPSuccess)

          response.body.to_s
        end
      end
    end
  end
end
