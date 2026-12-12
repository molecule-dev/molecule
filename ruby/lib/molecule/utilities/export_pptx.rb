# frozen_string_literal: true

require_relative 'export_pptx/image_safety'
require_relative 'export_pptx/zip_writer'
require_relative 'export_pptx/xml_helpers'
require_relative 'export_pptx/chart_xml'
require_relative 'export_pptx/slide_xml'
require_relative 'export_pptx/builder'
require_relative 'export_pptx/handler'

module Molecule
  module Utilities
    # Pure-Ruby OOXML (.pptx) presentation deck exporter and HTTP handler.
    module ExportPptx
      PPTX_CONTENT_TYPE = DeckBuilder::PPTX_CONTENT_TYPE

      module_function

      def export_pptx(deck, options = {})
        DeckBuilder.new(deck, options).build
      end

      def sanitize_filename(name)
        DeckBuilder.sanitize_filename(name)
      end

      def create_pptx_export_handler(handler_options = {})
        Handler.create_pptx_export_handler(handler_options)
      end

      def sniff_blocked_format(bytes)
        ImageSafety.sniff_blocked_format(bytes)
      end

      def blocked_format_from_label(label)
        ImageSafety.blocked_format_from_label(label)
      end

      def assert_safe_image_format(input)
        ImageSafety.assert_safe_image_format(input)
      end

      def sniff_image_mime(bytes)
        ImageSafety.sniff_image_mime(bytes)
      end
    end
  end
end
