# frozen_string_literal: true

require 'json'

module Molecule
  module Providers
    module Structured
      # Expose the localization key while keeping the underlying model error private.
      class ModelError < StandardError
        attr_reader :error_key

        def initialize(message, event)
          @error_key = event[:errorKey]
          super(message)
        end
      end

      # Find the first balanced object, ignoring braces inside JSON string literals.
      class ObjectReader
        def self.extract(raw)
          fenced = raw[/```(?:json)?\s*(.*?)```/im, 1]
          text = fenced.to_s.empty? ? raw : fenced
          start = text.index('{')
          return unless start

          new.read(text[start..])
        end

        def initialize
          @depth = 0
          @quoted = @escaped = false
        end

        def read(text)
          text.each_char.with_index do |char, index|
            advance(char)
            return text[..index] if @depth.zero?
          end
          nil
        end

        private

        def advance(char)
          return @escaped = false if @escaped

          if char == '"'
            @quoted = !@quoted
          elsif @quoted
            @escaped = char == '\\'
          elsif char == '{'
            @depth += 1
          elsif char == '}'
            @depth -= 1
          end
        end
      end

      # Shared bond resolution, event collection and score coercion.
      class Completion
        def initialize(ai_provider: nil, **config)
          @provider = ai_provider
          @config = config
        end

        def name = 'llm'

        private

        def resolve(named = @provider)
          return @provider if @provider && !@provider.is_a?(String)

          require_relative '../../interfaces/ai'
          return Molecule::Ai.require_provider if named.to_s.empty?

          Molecule::Ai.provider_by_name(named) || raise(missing(named))
        end

        def complete(adapter, **options)
          raw = +''
          usage = nil
          adapter.chat(**options.compact, stream: false).each do |event|
            case event[:type]
            when 'text' then raw << event[:content]
            when 'done', 'usage' then usage = event[:usage]
            when 'error' then raise(failure(event))
            end
          end
          [raw, usage]
        end

        def number(value)
          return 1 if value == true

          value = value.join(',') if value.is_a?(Array)
          score = Float(value, exception: false)
          score&.finite? ? score.clamp(0, 1) : 0
        end
      end
    end
  end
end
