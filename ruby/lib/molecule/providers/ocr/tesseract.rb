# frozen_string_literal: true

require 'json'
require 'open3'

module Molecule
  module Providers
    # Self-hosted Tesseract OCR provider.
    module Ocr
      # Default CLI-backed worker used when no custom worker factory is injected.
      class TesseractCliWorker
        def initialize(language, _oem, opts = {})
          @language = language
          @tessdata_dir = opts[:langPath]
        end

        def recognize(bytes)
          args = ['tesseract', 'stdin', 'stdout', '-l', @language]
          args.push('--tessdata-dir', @tessdata_dir) if @tessdata_dir
          stdout, stderr, status = Open3.capture3(*args, stdin_data: bytes.b, binmode: true)
          raise "Tesseract failed: #{stderr.strip}" unless status.success?

          { data: { text: stdout } }
        end

        def terminate = nil
      end

      # Self-hosted Tesseract implementation of OcrProvider matching @molecule/api-ocr-tesseract.
      class TesseractOcrProvider
        LANGUAGE_PATTERN = /\A[A-Za-z0-9_]+([+-][A-Za-z0-9_]+)*\z/

        def self.validate_language(language)
          return language if language.is_a?(String) && LANGUAGE_PATTERN.match?(language)

          raise ArgumentError, "Invalid Tesseract language code: #{JSON.generate(language)}. " \
                               'Use traineddata code(s) like "eng", "eng+deu" or "chi_sim" — ' \
                               'letters, digits and underscores joined by "+" or "-", without path separators.'
        end

        def initialize(config = {})
          @config = (config || {}).transform_keys(&:to_sym)
          @worker_factory = @config[:worker_factory] || ->(lang, oem, opts) { TesseractCliWorker.new(lang, oem, opts) }
          @workers = {}
        end

        def name = 'tesseract'

        def recognize(input, options = nil)
          opts = (options || {}).transform_keys(&:to_sym)
          src = input.transform_keys(&:to_sym)
          lang = self.class.validate_language(opts[:language] || @config[:language] || 'eng')
          result = worker_for(lang).recognize(src.fetch(:data).b)
          format_result(result)
        end

        def dispose
          pending = @workers.values
          @workers.clear
          pending.each { |worker| safe_terminate(worker) }
          nil
        end

        private

        def worker_for(language)
          return @workers[language] if @workers.key?(language)

          @workers[language] = @worker_factory.call(language, 1, worker_options)
        rescue StandardError
          @workers.delete(language)
          raise
        end

        def worker_options
          opts = {}
          opts[:langPath] = @config[:langPath] if @config[:langPath]
          opts[:cachePath] = @config[:cachePath] if @config[:cachePath]
          opts[:gzip] = @config[:gzip] unless @config[:gzip].nil?
          opts
        end

        def format_result(result)
          data = (result[:data] || result['data'] || {}).transform_keys(&:to_sym)
          text = data[:text] || ''
          page = { pageNumber: 1, text: }
          page[:confidence] = data[:confidence] / 100.0 if data[:confidence].is_a?(Numeric)
          { text:, pages: [page] }
        end

        def safe_terminate(worker)
          worker.terminate
        rescue StandardError
          nil
        end
      end

      module_function

      def create_tesseract_provider(config = {})
        TesseractOcrProvider.new(config)
      end
    end
  end
end
