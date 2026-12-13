# frozen_string_literal: true

require 'base64'
require_relative 'service'

module Molecule
  module Providers
    module Hosted
      # State and question ids are application data. Only forward supported API options.
      class Decisions < Service
        KIND = 'AI decisions'
        SCOPE = 'ai-decisions'
        LIMIT = 'The state, questions or images exceed the service limits (100k chars of text / 10 questions / ' \
                '3 images of 2 MB).'

        def initialize(**config)
          super(timeoutMs: 30_000, **config)
        end

        def decide(input)
          validate_questions(input[:questions] || {})
          validate_state(input[:state]) if input[:state].is_a?(String)
          body = input.slice(:state, :questions, :minConfidence)
          body[:images] = input[:images] if input[:images]
          signal = input[:signal]
          return request('ai-decisions/decide', **body) unless signal

          signal.run { request('ai-decisions/decide', **body) }
        end

        private

        def validate_questions(questions)
          if questions.empty?
            raise ServiceError.new('"questions" must be a non-empty object keyed by question id.', 400,
                                   'hostedServices.error.invalidInput')
          end
          return if questions.size <= 10

          raise ServiceError.new("#{questions.size} questions is over the limit of 10. #{LIMIT}", 413,
                                 'hostedServices.error.inputTooLarge')
        end

        def validate_state(value)
          size = value.encode('UTF-16LE').bytesize / 2
          return if size <= 100_000

          raise ServiceError.new("The state is #{size} characters; the limit is 100000.", 413,
                                 'hostedServices.error.inputTooLarge')
        end
      end

      # Convert binary audio at the HTTP boundary.
      class Speech < Service
        KIND = 'speech'
        SCOPE = 'speech'
        MAX_BYTES = 12 * 1024 * 1024
        LIMIT = 'Split the input: text into chunks of at most 4096 characters, audio into clips of at most 12 MB.'

        def initialize(**config)
          super(timeoutMs: 120_000, **config)
          @voice = config.fetch(:defaultVoice, 'alloy')
          @model = config.fetch(:defaultTTSModel, 'tts-1')
        end

        def synthesize(params)
          data = request('speech/synthesize', **speech_options(params))
          { audio: Base64.decode64(data.fetch(:audio)), contentType: data[:contentType] }
        end

        def speech_options(params)
          body = params.slice(:input).merge(voice: params[:voice] || @voice, model: params[:model] || @model)
          body[:responseFormat] = params[:responseFormat] unless params[:responseFormat].to_s.empty?
          body[:speed] = params[:speed] if params[:speed] && params[:speed] != 0
          body
        end
        private :speech_options

        def transcribe(params)
          audio = params.fetch(:audio)
          if audio.bytesize > MAX_BYTES
            message = "The audio is #{audio.bytesize} bytes; the hosted service accepts at most #{MAX_BYTES}. #{LIMIT}"
            raise ServiceError.new(message, 413, 'hostedServices.error.inputTooLarge')
          end
          fields = params.slice(:filename, :model, :language, :prompt).reject { |_, v| v.to_s.empty? }
          request('speech/transcribe', audio: Base64.strict_encode64(audio), **fields)
        end
      end

      # Remove expiring broker URLs before forwarding generated images.
      class ImageGeneration < Service
        KIND = 'image'
        SCOPE = 'image-generation'
        LIMIT = 'Prompts are limited to 2000 characters.'
        OPTIONS = { model: %w[gpt-image-1.5 gpt-image-1 gpt-image-1-mini],
                    size: %w[1024x1024 1024x1536 1536x1024], quality: %w[low medium high] }.freeze

        def initialize(**config)
          super(timeoutMs: 120_000, **config)
        end

        def generate(params)
          validate(params)
          result = request('image-generation/generate', **params.slice(:prompt, :n, *OPTIONS.keys))
          unless result[:images].is_a?(Array)
            raise ServiceError.new('molecule.dev returned a malformed image-generation response.', 502)
          end

          result.merge(images: result[:images].map { |image| image.slice(:base64, :revisedPrompt, :seed) })
        end

        private

        def hint(status)
          return super unless status == 400

          'The prompt or an option was refused by content moderation — reword it and retry.'
        end

        def invalid(message)
          raise ServiceError.new(message, 400, 'hostedServices.error.invalidInput')
        end

        def validate(params)
          validate_prompt(params[:prompt])
          validate_options(params)
        end

        def validate_prompt(prompt)
          unless prompt.is_a?(String) && !prompt.strip.empty?
            raise ServiceError.new('The prompt must be non-empty text.', 400)
          end

          validate_size(prompt, 2000, 'prompt')
        end

        def validate_options(params)
          invalid('"n" must be an integer from 1 to 4.') if params.key?(:n) && ![1, 2, 3, 4].include?(params[:n])
          OPTIONS.each { |key, choices| validate_option(key, choices, params[key]) if params.key?(key) }
        end

        def validate_option(key, choices, value)
          return if choices.include?(value)

          suffix = key == :quality ? ' — "auto" is not served because it has no published per-image price.' : '.'
          invalid(%("#{key}" must be one of: #{choices.join(', ')}#{suffix}))
        end
      end

      AI_FACTORIES = { 'ai-decisions' => Decisions, 'ai-speech' => Speech,
                       'ai-image-generation' => ImageGeneration }.to_h do |slot, provider|
        ["#{slot}-molecule", [slot.to_sym, -> { provider.new }]]
      end.freeze
    end
  end
end
