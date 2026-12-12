# frozen_string_literal: true

module Molecule
  module Providers
    module Translations
      # Keep caller placeholders separate from the numbered tokens sent to the translator.
      class NumberedMask
        AMAZON = /\{\{[[:space:]]*(\d+)[[:space:]]*\}\}/
        LLM = /⟦(\d+)⟧/
        attr_reader :text

        def initialize(text, tokens, amazon: false)
          @pattern = amazon ? AMAZON : LLM
          @offset = amazon ? (indices(text).max || -1) + 1 : 0
          @originals = []
          values = Array(tokens).uniq.reject(&:empty?).sort_by { |token| -token.encode('UTF-16LE').bytesize }
          @text = text.gsub(Regexp.union(values)) { |match| placeholder(match, amazon) }
        end

        def intact?(text) = indices(text).sort == (0...@originals.size).to_a

        def restore(translated)
          translated.gsub(@pattern) do |match|
            index = Regexp.last_match(1).to_i - @offset
            index.negative? ? match : @originals.fetch(index, match)
          end
        end

        private

        def indices(text) = text.scan(@pattern).flatten.map(&:to_i)

        def placeholder(value, amazon)
          @originals << value
          index = @originals.size - 1 + @offset
          amazon ? "{{#{index}}}" : "⟦#{index}⟧"
        end
      end
    end
  end
end
