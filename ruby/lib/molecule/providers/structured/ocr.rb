# frozen_string_literal: true

require 'base64'
require_relative 'completion'

module Molecule
  module Providers
    module Structured
      # Pass only the provided byte slice to a vision-capable AI bond.
      class Ocr < Completion
        SYSTEM = [
          'You are an OCR engine. Transcribe EXACTLY the text visible in the image.',
          '- Output only recognized text: no commentary, no markdown fences, no preamble.',
          '- Preserve reading order (top to bottom, left to right) and original line breaks.',
          '- Transcribe text in its original language and script; do not translate.',
          '- Illegible text becomes a single "?" per unreadable word — never guess a plausible reading.',
          '- If the image contains no text, return an empty response.'
        ].join("\n").freeze

        def initialize(**config)
          super(ai_provider: config.delete(:ai), **config)
        end

        def recognize(input, options = {})
          language = options&.fetch(:language, nil) || @config[:language]
          text = read_text(request(input, language))
          { text:, pages: [{ pageNumber: 1, text: }] }
        end

        private

        def read_text(params)
          answer = +''
          resolve.chat(**params).each do |event|
            raise ModelError.new('The OCR model returned an error', event) if event[:type] == 'error'

            answer << event[:content] if event[:type] == 'text'
          end
          clean(answer.strip)
        end

        def clean(text) = text[/\A```[a-zA-Z]*\n(.*?)\n```\z/m, 1] || text

        def request(input, language)
          data = input.fetch(:data)
          image = { type: 'image', mediaType: input[:mimeType], data: Base64.strict_encode64(data) }
          messages = [{ role: 'user', content: [image, { type: 'text', text: prompt(language) }] }]
          limit = @config[:maxOutputTokens] || ((data.bytesize + 1) / 2).clamp(1024, 32_000)
          @config.slice(:temperature, :model).merge(system: instructions, messages:, maxTokens: limit)
        end

        def instructions
          extra = @config[:instructions]
          extra.to_s.empty? ? SYSTEM : "#{SYSTEM}\n- #{extra}"
        end

        def prompt(language)
          text = 'Transcribe all text in this image.'
          return text if language.to_s.empty?

          "#{text} The text is expected to be in \"#{language}\" — transcribe it in that language."
        end
      end
    end
  end
end
