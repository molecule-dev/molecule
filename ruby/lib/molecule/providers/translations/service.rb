# frozen_string_literal: true

require_relative '../../http'
require_relative 'mask'

module Molecule
  module Providers
    module Translations
      # Preserve status codes so quota exhaustion can be handled without parsing messages.
      class Error < StandardError
        attr_reader :status

        def initialize(message, status)
          @status = status
          super(message)
        end
      end

      # Shared HTTP contract for translation batches, language lists and usage.
      class Service
        def initialize(sleeper: ->(delay) { sleep(delay) }, **config)
          @config = config
          @sleeper = sleeper
          @key = config.fetch(:apiKey) { ENV.fetch("#{self.class::PREFIX}_API_KEY", '') }
          @url = config[:baseUrl] || ENV["#{self.class::PREFIX}_BASE_URL"] || default_url
        end

        def translate(params)
          texts = Array(params.fetch(:text))
          results = batches(texts).flat_map do |batch|
            masks = batch.map { |text| Mask.new(text, params, name.to_sym) }
            translate_batch(batch, masks, params)
          end
          { translations: results }
        end

        private

        def request(endpoint, url, body = nil)
          (self.class::RETRIES + 1).times do |attempt|
            response = exchange(url, body)
            return response[:data] if (200..299).cover?(response[:status])

            failed(endpoint, response) unless attempt < self.class::RETRIES && retryable?(response)
            @sleeper.call(delay(response, attempt))
          end
        end

        def exchange(url, body)
          options = { headers: headers.dup, responseType: 'text', redirect: 'manual', timeout: 60_000 }
          return Molecule::HTTP.get(url, **options) unless body

          options[:headers]['content-type'] = 'application/json'
          Molecule::HTTP.post(url, body, **options)
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          e.response
        end

        def failed(endpoint, response)
          status = response.fetch(:status)
          detail = error_text(response[:data])
          detail = "HTTP #{status}" if detail.to_s.empty?
          detail = detail.gsub(@key, '[redacted]') unless @key.empty?
          raise Error.new("#{self.class::LABEL} #{endpoint} API error (#{status}): #{detail}", status)
        end

        def error_text(text)
          data = JSON.parse(text, symbolize_names: true)
          detail_for(data) if data.is_a?(Hash)
        rescue JSON::ParserError
          text if text.length < 200
        end
      end
    end
  end
end
