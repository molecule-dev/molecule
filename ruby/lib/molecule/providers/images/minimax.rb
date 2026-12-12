# frozen_string_literal: true

require 'base64'
require_relative 'error'
require_relative '../../http'
require_relative '../../logger'

module Molecule
  module Providers
    module Images
      # Validate H3 model and edit constraints before serializing image references.
      module MiniMaxInput
        MODELS = %w[MiniMax-H3-Image MiniMax-H3-Image-Highspeed].freeze
        MASK = 'MiniMax H3-Image has no masked editing — the edits API rejects a mask with HTTP 400. ' \
               'Describe the edit in the prompt instead.'

        private

        def model_for(params)
          model = params[:model] || @config[:defaultModel] || ENV['MINIMAX_IMAGE_MODEL'] || MODELS.first
          return model if MODELS.include?(model)

          invalid(%("model" must be one of: #{MODELS.join(', ')} (got "#{model}").))
        end

        def count(number)
          return number if number.is_a?(Integer) && number.between?(1, 10)

          invalid(%("n" must be an integer between 1 and 10 (got #{number}).))
        end

        def size(value)
          return if value.nil? || value == 'auto'
          return value.strip if /\A\d+x\d+\z/.match?(value.strip)

          invalid(%("size" must be a "WIDTHxHEIGHT" string or "auto" (got "#{value}").))
        end

        def references(params)
          invalid(MASK) unless params[:mask].nil?
          items = [params.fetch(:image), *params[:images]]
          if items.length > 16
            invalid('MiniMax H3-Image accepts at most 16 reference images per edit; ' \
                    "got #{items.size} (image + images).")
          end
          items
        end

        def image_url(input)
          binary = input.encoding == Encoding::BINARY
          return input.strip if !binary && %r{\A(https?://|mm_file:|data:)}i.match?(input.strip)

          bytes = binary ? input : Base64.decode64(input)
          "data:image/#{image_type(bytes)};base64,#{Base64.strict_encode64(bytes)}"
        end

        def image_type(bytes)
          return 'jpeg' if bytes.start_with?("\xFF\xD8\xFF".b)
          return 'webp' if bytes.start_with?('RIFF') && bytes.byteslice(8, 4) == 'WEBP'

          'png'
        end
      end

      # Return successful results from a mixed batch and report failures through the logger.
      class MiniMax
        include MiniMaxInput

        Error = ImageError
        DEFAULT_BASE_URL = 'https://api.minimax.io'
        DEFAULT_MODEL = MiniMaxInput::MODELS.first
        MAX_REFERENCE_IMAGES = 16
        DEFAULT_TIMEOUT_MS = 610_000

        MISSING = 'MINIMAX_API_KEY is not set — MiniMax image generation is disabled. MiniMax API key — ' \
                  'Create an interface key in the MiniMax platform user center. Get it at ' \
                  'https://platform.minimax.io/ and add it to api/.env.'

        def initialize(**config)
          @config = config
        end

        def name = 'minimax'
        def generate(params) = perform(params, 'generations')
        def edit(params) = perform(params, 'edits')

        private

        def invalid(message) = raise(Error.new(message, 400))

        def perform(params, action)
          key = resolved_key
          raise ConfigNotConfiguredError, MISSING if key.strip.empty?

          model = model_for(params)
          items = references(params) if action == 'edits'
          body = payload(params, model)
          body[:images] = items.map { |item| { image_url: image_url(item) } } if items
          collect(post(action, key, body), model, action)
        end

        def resolved_key
          raw = @config[:apiKey]
          raw = ENV.fetch('MINIMAX_API_KEY', '') if raw.nil?
          raw.to_s
        end

        def payload(params, model)
          body = { model:, prompt: params[:prompt], n: count(params.fetch(:n, 1)), size: size(params[:size]) }.compact
          body[:response_format] = 'b64_json' if params[:responseFormat] == 'base64'
          body[:disable_prompt_enhanced] = true if @config[:disablePromptEnhanced] == true
          body
        end

        def post(action, key, body)
          base = @config[:baseUrl] || ENV['MINIMAX_BASE_URL'] || 'https://api.minimax.io'
          url = "#{base.strip.sub(%r{/+\z}, '').delete_suffix('/v1')}/v1/images/#{action}"
          headers = { 'content-type' => 'application/json', 'authorization' => "Bearer #{key}" }
          response = exchange(url, body, headers)
          failed(response, key) unless (200..299).cover?(response[:status])
          JSON.parse(response[:data], symbolize_names: true)
        rescue JSON::ParserError
          message = "MiniMax Images API error (502): 2xx response with a non-JSON body (HTTP #{response[:status]})."
          raise Error.new(message, 502), cause: nil
        end

        def exchange(url, body, headers)
          Molecule::HTTP.post(url, body, headers:, redirect: 'manual', responseType: 'text',
                                         timeout: @config.fetch(:timeoutMs, 610_000))
        rescue Molecule::HTTP::Error => e
          e.response || connection_error
        rescue StandardError
          connection_error
        end

        def connection_error = raise(Error.new('MiniMax request failed.', 0), cause: nil)

        def failed(response, key)
          detail, code = error_detail(response[:data])
          status = response.fetch(:status)
          detail = "HTTP #{status}" if detail.to_s.empty?
          raise Error.new("MiniMax Images API error (#{status}): #{detail.gsub(key, '[redacted]')}", status, code)
        end

        def error_detail(text)
          payload = JSON.parse(text, symbolize_names: true)
          error = payload[:error] if payload.is_a?(Hash)
          [error[:message], error[:code] || error[:type]] if error.is_a?(Hash)
        rescue JSON::ParserError
          [text] if text.length < 300
        end

        def collect(payload, model, action)
          bad, good = Array(payload[:data]).partition { |item| item[:error] }
          failures = bad.map { |row| row.fetch(:error) }
          failures.each { |error| log_failure(action, model, error) }
          no_results(failures) if good.empty?
          { images: good.map { |row| map_image(row) }, model: }
        end

        def map_image(row)
          row.slice(:url, :b64_json, :revised_prompt).reject { |_, value| value.to_s.empty? }
             .transform_keys(b64_json: :base64, revised_prompt: :revisedPrompt)
        end

        def log_failure(action, model, error)
          fields = { endpoint: action, model:, code: error[:code]&.to_s, itemMessage: error[:message] }
          Molecule::Logger.warn('MiniMax image generation item failed', fields.compact)
        end

        def no_results(errors)
          details = errors.map { |e| "[#{e[:code] || 'no code'}] #{e[:message] || 'no message'}" }
          text = details.empty? ? 'data[] was empty' : details.join('; ')
          message = "MiniMax Images API returned #{errors.size} failed image(s) and no successes: #{text}."
          raise Error.new(message, 502, errors.first&.dig(:code))
        end
      end
    end
  end
end
