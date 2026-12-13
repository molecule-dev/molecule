# frozen_string_literal: true

require_relative 'html_renderer'

module Molecule
  module Providers
    # PDFKit-compatible PDF generation and manipulation provider.
    module Pdf
      # Pure-Ruby PDFKit-compatible PDF provider for @molecule/api-pdf-pdfkit.
      class PdfkitProvider
        def initialize(config = {})
          @config = normalize_config(config || {})
          @open_delim = @config[:templateOpenDelimiter] || '{{'
          @close_delim = @config[:templateCloseDelimiter] || '}}'
        end

        def from_html(html, options = nil)
          HtmlLayout.new(@config, options).render(html)
        end

        def from_template(template, data, options = nil)
          html = HtmlParser.interpolate_template(template, data || {}, @open_delim, @close_delim)
          from_html(html, options)
        end

        def merge(pdfs)
          Manipulator.merge(pdfs)
        end

        def add_watermark(pdf, text, options = nil)
          Manipulator.add_watermark(pdf, text, options)
        end

        def get_page_count(pdf)
          Document.new(pdf).page_count
        end

        def get_metadata(pdf)
          Document.new(pdf).metadata.slice(:pageCount, :title, :author, :subject, :creator,
                                           :creationDate, :modificationDate)
        end

        private

        def normalize_config(cfg)
          cfg.transform_keys(&:to_sym)
        end
      end

      module_function

      def create_pdfkit_provider(config = {})
        PdfkitProvider.new(config)
      end
    end
  end
end
