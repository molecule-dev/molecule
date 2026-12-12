# frozen_string_literal: true

require 'base64'
require_relative 'hosted/bounded'

module Molecule
  module Providers
    # The upstream endpoints share manual redirects and redact malformed response bodies.
    module Classifiers
      # Keep the response body out of transport errors.
      module Transport
        private

        def classify_request(path, body)
          headers = { 'authorization' => "Bearer #{@key}", 'content-type' => 'application/json' }
          Molecule::HTTP.post("#{@url}/#{path}", body, headers:, responseType: 'text', redirect: 'manual',
                                                       timeout: @timeout)
        rescue Molecule::HTTP::Error => e
          e.response || network_failure
        rescue IOError, SystemCallError, SocketError, Timeout::Error, Molecule::HTTP::AbortError, OpenSSL::SSL::SSLError
          network_failure
        end

        def parsed(response)
          JSON.parse(response.fetch(:data), symbolize_names: true)
        rescue JSON::ParserError
          nil
        end
      end

      # The hosted classifier filters proprietary categories and reports stable broker errors.
      class Broker < Hosted::Service
        include Transport

        SCOPE = 'moderation'
        LIMIT = 'Text is limited to 100,000 characters and images to 4 MB per check.'
        KEYS = (Hosted::Bounded::KEYS - ['broker.error.capacityPaused']).freeze

        def initialize(**config)
          super(timeoutMs: 30_000, **config)
        end

        def check(content, options = {})
          classify('check', content:, **pick(options))
        end

        def check_image(image, options = {})
          if image.bytesize > 4_194_304
            raise Hosted::ServiceError.new("The image is #{image.bytesize} bytes. #{LIMIT}", 413,
                                           'hostedServices.error.inputTooLarge')
          end
          mime = options[:mimeType] || 'image/jpeg'
          classify('check-image', image: Base64.strict_encode64(image), mimeType: mime, **pick(options))
        end

        private

        def pick(options)
          body = options.slice(:threshold)
          body[:categories] = options[:categories] unless Array(options[:categories]).empty?
          body
        end

        def network_failure
          raise Hosted::ServiceError.new('The hosted moderation request failed.', 502)
        end

        def hint(status)
          return super unless status == 402

          "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, " \
            'or bond another classifier.'
        end

        def classify(operation, body)
          raise Hosted::ServiceError.new(MISSING, 401, 'hostedServices.error.tokenInvalid') if @key.empty?

          response = classify_request("moderation/#{operation}", body)
          data = parsed(response)
          refused(response, data) unless response[:status].between?(200, 299)
          verified_result(data)
        end

        def verified_result(data)
          unless data.is_a?(Hash)
            raise Hosted::ServiceError.new('The hosted moderation response must be an object.',
                                           502)
          end
          return data if [true, false].include?(data[:flagged]) && data[:categories].is_a?(Array)

          raise Hosted::ServiceError.new('The service returned an invalid moderation result.', 502,
                                         'hostedServices.error.invalidResponse')
        end

        def refused(response, data)
          key = data[:errorKey] || data[:code] if data.is_a?(Hash)
          status = response.fetch(:status)
          message = hint(status) || "The hosted moderation service returned HTTP #{status}."
          raise Hosted::BrokerError.new(message, status, KEYS.include?(key) ? key : nil,
                                        response.dig(:headers, 'retry-after'))
        end
      end

      # Apply caller thresholds after filtering, preserving source order for ties.
      class OpenAI
        include Transport

        class Error < Hosted::ServiceError; end

        def name = 'openai'

        def initialize(**config)
          @url = config.fetch(:baseUrl) { ENV.fetch('OPENAI_BASE_URL', 'https://api.openai.com') }.sub(%r{/+\z}, '')
          @model = config.fetch(:model, 'omni-moderation-latest')
          @timeout = config.fetch(:timeoutMs, 30_000)
          @key = config.fetch(:apiKey) { ENV.fetch('OPENAI_API_KEY', '') }
        end

        def check(content, options = {})
          evaluate(moderate(type: 'text', text: content), options)
        end

        def check_image(image, options = {})
          url = "data:#{options[:mimeType] || 'image/jpeg'};base64,#{Base64.strict_encode64(image)}"
          evaluate(moderate(type: 'image_url', image_url: { url: }), options)
        end

        private

        def network_failure(status = 0)
          raise Error.new('OpenAI moderation request failed.', status)
        end

        def moderate(item)
          raise Error.new('OPENAI_API_KEY is not set.', 401) if @key.empty?

          path = URI(@url).path.end_with?('/v1') ? 'moderations' : 'v1/moderations'
          response = classify_request(path, model: @model, input: [item])
          status = response[:status]
          network_failure(status) unless status.between?(200, 299)
          extract(parsed(response) || network_failure, status)
        end

        def extract(data, status)
          results = data[:results] if data.is_a?(Hash)
          entry = results.first if results.is_a?(Array)
          raise Error.new('OpenAI moderation returned no result.', status) unless entry.is_a?(Hash)
          return entry if entry[:categories].is_a?(Hash) && entry[:category_scores].is_a?(Hash)

          raise Error.new('OpenAI moderation returned no scores.', status)
        end

        def evaluate(entry, options)
          wanted = Array(options[:categories])
          rows = entry[:category_scores].filter_map do |key, score|
            next unless wanted.empty? || wanted.include?(key.to_s)

            category(key, score, entry[:categories][key], options)
          end
          ordered_result(rows)
        end

        def ordered_result(rows)
          ordered = rows.each_with_index.sort_by { |row, i| [-row[:score], i] }.map(&:first)
          { flagged: ordered.any? { |row| row[:flagged] }, categories: ordered }
        end

        def category(key, score, flag, options)
          unless score.is_a?(Numeric) && score.between?(0, 1)
            raise Error.new('The moderation response has an invalid category score.', 200)
          end

          flagged = options.key?(:threshold) ? score >= options[:threshold] : flag == true
          { category: key.to_s, score:, flagged: }
        end
      end

      FACTORIES = { 'content-moderation-openai' => [:'content-classifier', -> { OpenAI.new }],
                    'content-moderation-molecule' => [:'content-classifier', -> { Broker.new }] }.freeze
    end
  end
end
