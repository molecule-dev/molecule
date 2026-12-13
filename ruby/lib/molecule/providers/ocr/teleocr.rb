# frozen_string_literal: true

require 'base64'
require_relative '../../interfaces/ai'
require_relative 'otsl'

module Molecule
  module Providers
    # OCR providers (TeleOCR, Tesseract, Textract).
    module Ocr
      DEFAULT_TELEOCR_MODEL = 'StarDoc-AI/TeleOCR'
      DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS = 4096
      TELEOCR_SYSTEM_PROMPT = 'You are a helpful assistant.'
      TELEOCR_LAYOUT_IMAGE_SIZE = 1036

      TELEOCR_PROMPTS = {
        text: 'Please output the text content from the image.',
        table: 'This is the image of a table. Please output the table in OTSL format.',
        formula: 'Please write out the expression of the formula in the image using LaTeX format.',
        code: 'The image contains a code snippet, please output the parsing result.',
        layout: 'Analyze the image layout.',
        distortedLayout: "\nMulti-point Layout Segmentation Analysis.",
        scientificFigure: 'This is a scientific figure. Please extract the table implied by this figure.'
      }.freeze

      # Raised when TeleOCR exhausts its output token budget.
      class TeleOcrTruncatedError < StandardError
        attr_reader :partial_text, :max_output_tokens

        def initialize(partial_text, max_output_tokens)
          @partial_text = partial_text
          @max_output_tokens = max_output_tokens
          super("TeleOCR output reached the #{max_output_tokens}-token limit; the transcription is truncated.")
        end
      end

      # Raised when the underlying AI model emits an error event.
      class TeleOcrModelError < StandardError
        attr_reader :error_key

        def initialize(message, error_key = nil)
          @error_key = error_key
          super(message)
        end
      end

      # TeleOCR implementation of OcrProvider backed by an @molecule/api-ai provider.
      class TeleOcrProvider
        def initialize(config = {})
          @config = (config || {}).transform_keys(&:to_sym)
        end

        def name = 'teleocr'

        def recognize(input, _options = nil)
          text = ask(input.transform_keys(&:to_sym))
          { text:, pages: [{ pageNumber: 1, text: }] }
        end

        private

        def ask(input)
          ai = @config[:ai] || Molecule::Ai.require_provider
          max_tokens = @config[:maxOutputTokens] || DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS
          answer, output_tokens = consume_stream(ai.chat(build_request(input, max_tokens)))
          text = answer.strip
          raise TeleOcrTruncatedError.new(text, max_tokens) if output_tokens >= max_tokens

          text
        end

        def resolve_model
          return @config[:model] unless @config[:model].nil?

          env_model = ENV.fetch('TELEOCR_MODEL', '')
          env_model.empty? ? DEFAULT_TELEOCR_MODEL : env_model
        end

        def build_request(input, max_tokens)
          img = { type: 'image', mediaType: input.fetch(:mimeType), data: Base64.strict_encode64(input.fetch(:data).b) }
          {
            system: TELEOCR_SYSTEM_PROMPT,
            messages: [{ role: 'user', content: [img, { type: 'text', text: TELEOCR_PROMPTS[:text] }] }],
            model: resolve_model, temperature: 0, maxTokens: max_tokens
          }
        end

        def consume_stream(events)
          answer = +''
          output_tokens = 0
          events.each do |raw|
            output_tokens = handle_event(raw.transform_keys(&:to_sym), answer, output_tokens)
          end
          [answer, output_tokens]
        end

        def handle_event(event, answer, output_tokens)
          case event[:type]
          when 'text' then (answer << event[:content].to_s) && output_tokens
          when 'usage', 'done' then [output_tokens, extract_output_tokens(event)].max
          when 'error' then raise TeleOcrModelError.new("TeleOCR model error: #{event[:message]}", event[:errorKey])
          else output_tokens
          end
        end

        def extract_output_tokens(event)
          usage = event[:usage]
          return 0 unless usage.is_a?(Hash)

          (usage[:outputTokens] || usage['outputTokens'] || 0).to_i
        end
      end

      module_function

      def create_teleocr_provider(config = {})
        TeleOcrProvider.new(config)
      end

      def convert_otsl_to_html(otsl) = Otsl.convert_otsl_to_html(otsl)
      def format_formula(latex) = Otsl.format_formula(latex)
    end
  end
end
