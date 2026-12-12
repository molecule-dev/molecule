# frozen_string_literal: true

require_relative '../../http'
require_relative 'limits'
require_relative 'wire'

module Molecule
  module Providers
    module Decisions
      # Preserve the upstream status for callers that handle throttling or validation.
      class Failure < StandardError
        attr_reader :status

        def initialize(label, response)
          @status = response[:status]
          super("#{label} decision request failed (#{status}): #{detail(label, response[:data].to_s)}")
        end

        private

        def detail(label, text)
          body = JSON.parse(text, symbolize_names: true)
          if body.is_a?(Hash)
            return body[:detail] if body[:detail].is_a?(String)
            return errors(body[:detail]) if structured?(label, body[:detail])
            return body[:error][:message] if message?(body[:error])
          end
          fallback(text)
        rescue JSON::ParserError
          fallback(text)
        end

        def structured?(label, value) = %w[Jeff Kev Intern-Decision].include?(label) && value.is_a?(Array)

        def message?(error) = error.is_a?(Hash) && error[:message].is_a?(String)

        def fallback(text) = text.length.between?(1, 299) ? text : "HTTP #{status}"

        def errors(items)
          items.map { |item| [Array(item[:loc]).join('.'), item[:msg]].compact.reject(&:empty?).join(': ') }.join('; ')
        end
      end

      # Share the retry budget and headers across attempts.
      module Delivery
        private

        def request_headers
          headers = { 'content-type' => 'application/json' }
          headers['authorization'] = "Bearer #{@key}" unless @key.to_s.empty?
          headers.merge!(@headers.call) if @headers
          headers
        end

        def post(body, signal)
          deliver(body, signal, request_headers)
        end

        def transmit(body, signal, headers)
          Molecule::HTTP.post(@url, body, headers:, responseType: 'text', signal:)
        end

        def deliver(body, signal, headers)
          attempts = 0
          begin
            response = transmit(body, signal, headers)
            JSON.parse(response[:data], symbolize_names: true)
          rescue Molecule::HTTP::Error => e
            raise unless e.response

            backoff(e.response, attempts)
            attempts += 1
            retry
          end
        end

        def backoff(response, attempts)
          unless attempts < 3 && [429, 502, 503, 504, 529].include?(response[:status])
            raise Failure.new(@label, response)
          end

          delay = Float(response[:headers]['retry-after'], exception: false)
          sleep(delay&.positive? ? [delay, 10].min : 0.25 * (2**attempts))
        end
      end

      # Common decision input normalization and payload encoding.
      module Protocol
        include Limits
        include Delivery

        attr_reader :name

        def decide(input)
          signal = input[:signal]
          input = JSON.parse(JSON.generate(input.except(:signal)), symbolize_names: true)
          images = input[:images] || []
          validate(input, images)
          body = payload(input, images)
          response = Timeout.timeout(@timeout) { post(body, signal) }
          Wire.result(input, response)
        end

        private

        def intern? = name == 'intern-decision'

        def select_model(value, fallback)
          return fallback if value.to_s.empty? && %w[kev jeff].include?(name)

          value || fallback
        end

        def include_model?(model) = !intern? && (name != 'laya' || !model.to_s.empty?)

        def payload(input, images)
          questions = input[:questions].to_h { |id, item| [id, Wire.question(id, item)] }
          body = { state: input[:state], questions: }
          model = select_model(input[:model], @model)
          body[:model] = model if include_model?(model)
          body[:images] = images.map { |image| encode_image(image) } unless images.empty?
          body
        end
      end

      # Each model family uses a different set of input constraints.
      class Provider
        include Protocol

        SETTINGS = {
          'jev' => ['Jev', 'https://api.typesafe.ai', 'jev-latest', nil],
          'jeff' => ['Jeff', 'http://localhost:8000', 'jeff-latest', 26],
          'kev' => ['Kev', 'http://localhost:8008', 'kev-latest', 255],
          'laya' => ['Laya', 'http://localhost:8000', nil, nil],
          'intern-decision' => ['Intern-Decision', 'http://127.0.0.1:7860', nil, 62]
        }.freeze

        def initialize(name, **options)
          @name = name
          @label, url, model, max = SETTINGS.fetch(name)
          configure_endpoint(options, url)
          @model = select_model(options[:model], model)
          @max = %w[kev jeff].include?(name) ? options.fetch(:max_options, max) : max
          @timeout = options.fetch(:timeout_ms, 120_000) / 1000.0 if name == 'kev'
          @headers = options[:headers]
        end

        private

        def env_prefix = name == 'jev' ? 'TYPESAFE' : name.upcase.tr('-', '_')

        def configure_endpoint(options, url)
          prefix = env_prefix
          env_url = name == 'jev' ? 'TYPESAFE_BASE_URL' : "#{prefix}_URL"
          base = [options[:base_url], ENV.fetch(env_url, nil), url].find { |v| !v.to_s.empty? }
          @url = base.sub(%r{/+\z}, '') + (intern? ? '/v1/decisions' : '/v1/systemone')
          @key = options[:api_key] || ENV.fetch("#{prefix}_API_KEY", nil)
        end

        def encode_image(image)
          return { type: image[:mimeType], data: image[:data] } if intern?

          "data:#{image[:mimeType]};base64,#{image[:data]}"
        end
      end

      FACTORIES = Provider::SETTINGS.keys.to_h do |name|
        ["ai-decisions-#{name}", [:'ai-decisions', -> { Provider.new(name) }]]
      end.freeze
    end
  end
end
