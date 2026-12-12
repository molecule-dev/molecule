# frozen_string_literal: true

require_relative '../pdf/text_extractor'

module Molecule
  module Providers
    # Document text extraction providers.
    module DocumentText
      DOCUMENT_TEXT_LIMITS = {
        maxTextChars: 500_000,
        maxPages: 500,
        maxPasswordChars: 256
      }.freeze

      # Pure-Ruby PDF text extraction provider matching @molecule/api-document-text-pdfjs.
      class PdfjsDocumentTextProvider
        INFO_KEYS = %i[title author subject creator producer].freeze

        def initialize(config = {})
          cfg = (config || {}).transform_keys(&:to_sym)
          @max_text_chars = cfg.fetch(:maxTextChars, DOCUMENT_TEXT_LIMITS[:maxTextChars])
          @default_max_pages = cfg.fetch(:maxPages, DOCUMENT_TEXT_LIMITS[:maxPages])
        end

        def name = 'pdfjs'

        def extract(input, options = nil)
          src = input.is_a?(Hash) ? input.transform_keys(&:to_sym) : {}
          opts = (options || {}).transform_keys(&:to_sym)
          validate_input(src)
          max_pages, include_pages = validate_options(opts)
          doc = open_document(src)
          build_result(doc, max_pages, include_pages)
        end

        private

        def validate_input(src)
          data = src[:data]
          unless data.is_a?(String) && !data.empty?
            raise ArgumentError, '"data" must be non-empty PDF bytes (Uint8Array or Buffer).'
          end

          validate_password(src[:password]) if src.key?(:password) && !src[:password].nil?
        end

        def validate_password(password)
          raise ArgumentError, '"password" must be non-empty text when given.' unless password.is_a?(String) &&
                                                                                      !password.empty?

          limit = DOCUMENT_TEXT_LIMITS[:maxPasswordChars]
          len = password.encode('UTF-16LE').bytesize / 2
          raise ArgumentError, "\"password\" is #{len} characters; the limit is #{limit}." if len > limit
        end

        def validate_options(opts)
          [validate_max_pages(opts), validate_include_pages(opts)]
        end

        def validate_max_pages(opts)
          max_pages = opts[:maxPages].nil? ? @default_max_pages : opts[:maxPages]
          limit = DOCUMENT_TEXT_LIMITS[:maxPages]
          return max_pages if max_pages.is_a?(Integer) && max_pages.between?(1, limit)

          raise ArgumentError, "\"maxPages\" must be an integer from 1 to #{limit}."
        end

        def validate_include_pages(opts)
          include_pages = opts[:includePages]
          include_pages = true if include_pages.nil?
          return include_pages if [true, false].include?(include_pages)

          raise ArgumentError, '"includePages" must be a boolean.'
        end

        def open_document(src)
          doc = Pdf::Document.new(src[:data])
          raise ArgumentError, 'Password required for encrypted PDF document.' if doc.encrypted? && !src[:password]

          doc
        end

        def build_result(doc, max_pages, include_pages)
          pages = doc.pages
          kept = extract_kept_pages(doc, pages, max_pages)
          text, truncated = truncate_joined(kept)
          info = extract_info(doc)
          result = {
            text:, pages: include_pages ? kept : [], pageCount: pages.length,
            truncated:, pagesOmitted: pages.length - (include_pages ? kept.length : 0)
          }
          result[:info] = info if info
          result
        end

        def extract_kept_pages(doc, pages, max_pages)
          count = [pages.length, max_pages].min
          (0...count).map do |idx|
            { pageNumber: idx + 1, text: Pdf::PageTextExtractor.new(doc, pages[idx]).extract }
          end
        end

        def truncate_joined(kept)
          joined = kept.map { |page| page[:text] }.join("\n\n")
          truncated = joined.length > @max_text_chars
          [truncated ? joined[0, @max_text_chars] : joined, truncated]
        end

        def extract_info(doc)
          raw = doc.metadata
          picked = INFO_KEYS.each_with_object({}) do |key, out|
            val = meta_string(raw[key])
            out[key] = val if val
          end
          picked.empty? ? nil : picked
        rescue StandardError
          nil
        end

        def meta_string(value)
          return nil unless value.is_a?(String)

          trimmed = value.strip
          trimmed.empty? ? nil : trimmed[0, 2000]
        end
      end

      module_function

      def create_provider(config = {})
        PdfjsDocumentTextProvider.new(config)
      end
    end
  end
end
