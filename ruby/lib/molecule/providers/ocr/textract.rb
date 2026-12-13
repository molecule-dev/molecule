# frozen_string_literal: true

require 'json'
require_relative '../../analytics'
require_relative 'textract_client'

module Molecule
  module Providers
    # Amazon Textract OCR provider.
    module Ocr
      # AWS Textract implementation of OcrProvider matching @molecule/api-ocr-textract.
      class TextractOcrProvider
        ACCEPTED_MIME_TYPES = %w[image/png image/jpeg image/jpg].freeze
        MAX_BYTES = 5 * 1024 * 1024

        def self.resolve_region(config = nil)
          cfg = (config || {}).transform_keys(&:to_sym)
          return cfg[:region] unless cfg[:region].nil?

          non_empty(ENV.fetch('AWS_TEXTRACT_REGION', nil)) ||
            non_empty(ENV.fetch('AWS_REGION', nil)) || 'us-east-1'
        end

        def self.build_textract_client(config = nil)
          cfg = (config || {}).transform_keys(&:to_sym)
          region = resolve_region(cfg)
          endpoint = cfg[:endpoint] || non_empty(ENV.fetch('AWS_TEXTRACT_ENDPOINT', nil)) ||
                     "https://textract.#{region}.amazonaws.com"
          TextractClient.new(region:, endpoint:, credentials: cfg[:credentials], transport: cfg[:transport])
        end

        def self.non_empty(val) = val.is_a?(String) && !val.empty? ? val : nil

        def initialize(config = nil)
          @config = config&.transform_keys(&:to_sym)
          @client = nil
        end

        def name = 'textract'

        def recognize(input, _options = nil)
          src = input.transform_keys(&:to_sym)
          assert_accepted(src)
          run_recognize(src)
        end

        private

        def run_recognize(src)
          @client ||= self.class.build_textract_client(@config)
          response = @client.detect_document_text(src.fetch(:data))
          assemble_result(response['Blocks'] || response[:Blocks] || [])
        rescue StandardError => e
          Molecule::Analytics.track_bond_failure(bond: 'ocr-textract', operation: 'recognize', error: e)
          raise
        end

        def assert_accepted(src)
          assert_mime_type(src[:mimeType])
          assert_byte_size(src.fetch(:data).bytesize)
        end

        def assert_mime_type(mime)
          return if ACCEPTED_MIME_TYPES.include?(mime)

          raise ArgumentError, "AWS Textract accepts PNG or JPEG images only, got #{JSON.generate(mime)}. " \
                               'Convert the image first (TIFF/BMP/PDF need the asynchronous Textract APIs, ' \
                               'which this bond does not cover).'
        end

        def assert_byte_size(size)
          return unless size > MAX_BYTES

          mb = format('%.1f', size / 1024.0 / 1024.0)
          raise ArgumentError, "AWS Textract accepts documents up to 5 MB, got #{mb} MB. " \
                               'Downscale or re-encode the image before recognizing.'
        end

        def assemble_result(blocks)
          lines = blocks.select { |b| (b['BlockType'] || b[:BlockType]) == 'LINE' }
          text = lines.map { |line| (line['Text'] || line[:Text] || '').to_s }.join("\n")
          confidence = mean_confidence(lines)
          { text:, pages: [{ pageNumber: 1, text:, confidence: }.compact] }
        end

        def mean_confidence(lines)
          scored = lines.filter_map do |line|
            val = line['Confidence'] || line[:Confidence]
            val if val.is_a?(Numeric)
          end
          scored.empty? ? nil : scored.sum.to_f / scored.length / 100.0
        end
      end

      module_function

      def create_textract_provider(config = nil)
        TextractOcrProvider.new(config)
      end

      def resolve_region(config = nil) = TextractOcrProvider.resolve_region(config)
      def build_textract_client(config = nil) = TextractOcrProvider.build_textract_client(config)
    end
  end
end
