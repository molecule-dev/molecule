# frozen_string_literal: true

module Molecule
  module Providers
    module Translations
      # Protect the longest match first. Each occurrence gets its own placeholder.
      class Mask
        ENTITIES = { 'amp' => '&', 'lt' => '<', 'gt' => '>', 'quot' => '"', 'apos' => "'", 'nbsp' => "\u00a0" }.freeze
        ENTITY = /&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/i
        TAGS = { google: ['<span translate="no">', '</span>'], deepl: ['<x>', '</x>'] }.freeze

        attr_reader :text

        def initialize(text, params, vendor)
          @markup = params.key?(:tagHandling)
          @originals = []
          @start, @finish = TAGS.fetch(vendor)
          tokens = Array(params[:protect])
          @raw = vendor == :deepl && tokens.empty?
          @text = @raw ? text : protect(text, tokens)
        end

        def restore(translated)
          return translated if @raw

          pattern = /#{Regexp.escape(@start)}([[:space:]]*)(\d+)([[:space:]]*)#{Regexp.escape(@finish)}/
          decode(translated).gsub(pattern) do |match|
            item = @originals[Regexp.last_match(2).to_i]
            item ? "#{Regexp.last_match(1)}#{item}#{Regexp.last_match(3)}" : match
          end
        end

        private

        def protect(text, tokens)
          values = tokens.uniq.reject(&:empty?).map { |token| escape(token) }
          return escape(text) if values.empty?

          regex = pattern(values)
          escape(text).gsub(regex) do |match|
            @originals << decode(match)
            "#{@start}#{@originals.size - 1}#{@finish}"
          end
        end

        def pattern(values) = Regexp.union(values.sort_by { |token| -token.encode('UTF-16LE').bytesize })

        def escape(text)
          return text if @markup

          text.gsub('&', '&amp;').gsub('<', '&lt;').gsub('>', '&gt;')
        end

        def decode(text)
          return text if @markup

          text.gsub(ENTITY) { entity(Regexp.last_match(1).downcase) }
        end

        def entity(token)
          return ENTITIES.fetch(token) unless token.start_with?('#')

          number = token.start_with?('#x') ? token[2..].to_i(16) : token[1..].to_i
          number.chr(Encoding::UTF_8)
        end
      end
    end
  end
end
