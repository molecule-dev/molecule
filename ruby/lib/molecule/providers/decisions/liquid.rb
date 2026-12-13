# frozen_string_literal: true

require_relative 'provider'

module Molecule
  module Providers
    module Decisions
      # Resolve hosted and self-hosted endpoints per request to support secret rotation.
      class Liquid
        def name = 'liquid-d1'

        def initialize(**options)
          @options = options
        end

        def decide(input)
          Request.new(**@options).decide(input)
        end

        # A retry obtains fresh headers and can be interrupted while waiting.
        class Request
          include Protocol

          TYPES = %w[image/jpeg image/png image/webp image/gif].freeze
          NO_KEY = 'LIQUID_API_KEY is not set. Create a key at console.liquid.ai (Dashboard > API Keys), ' \
                   'or set LIQUID_DECISIONS_URL to a llama-server running d1 ' \
                   '(llama-server -hf LiquidAI/d1-3B-GGUF:Q8_0) to self-host without a key.'
          FREE = "model 'd1:free' does not accept images (it is text-only); use model 'd1', " \
                 'or self-host d1-3B with LIQUID_DECISIONS_URL.'

          def initialize(**options)
            @name = 'liquid-d1'
            @label = 'Liquid d1'
            @key = options[:api_key] || ENV.fetch('LIQUID_API_KEY', nil)
            @model = options[:model] || 'd1'
            @headers = options[:headers]
            @timeout = options.fetch(:timeout_ms, 30_000) / 1000.0
            configure_urls(options)
          end

          private

          def configure_urls(options)
            base = endpoint(options[:base_url], 'LIQUID_BASE_URL', 'https://api.liquid.ai')
            local = endpoint(options[:decisions_url], 'LIQUID_DECISIONS_URL', '')
            @hosted = local.empty?
            @url = @hosted ? "#{base}/decisions/v1/systemone" : "#{local}/v1/systemone"
          end

          def endpoint(value, key, fallback)
            ([value, ENV.fetch(key, nil)].find { |v| !v.to_s.empty? } || fallback).sub(%r{/+\z}, '')
          end

          def validate(input, images)
            super
            reject_input(NO_KEY) if @hosted && @key.to_s.empty?
          end

          def validate_images_for_text(images, input)
            reject_input(FREE) if !images.empty? && (input[:model] || @model) == 'd1:free'
          end

          def validate_images(images)
            reject_input("#{images.length} images passed; the API accepts at most 8.") if images.size > 8
            images.each do |image|
              mime = image[:mimeType]
              unless TYPES.include?(mime)
                reject_input(%(image type "#{mime}" is not supported; use #{TYPES.join(', ')}.))
              end
              reject_input('each image needs base64 `data` (no `data:` URL prefix).') if image[:data].to_s.empty?
            end
          end

          def validate_questions(questions)
            questions.each do |id, question|
              next unless question[:type] == 'score'

              count = question[:criteria].size
              next if count.between?(2, 10)

              reject_input(%(score question "#{id}" has #{count} levels; d1 answers 2–10, lowest first.))
            end
          end

          def encode_image(image) = { content_type: image[:mimeType], base64: image[:data] }

          def post(body, signal)
            signal ? signal.run { deliver(body, nil, nil) } : deliver(body, nil, nil)
          rescue JSON::ParserError => e
            message = "2xx response with a non-JSON body (HTTP #{@status}): #{e.message}"
            raise Failure.new(@label, status: 502, data: JSON.generate(detail: message))
          end

          def transmit(body, signal, _headers)
            response = super(body, signal, request_headers)
            @status = response[:status]
            response
          end
        end
      end
    end
  end
end
