# frozen_string_literal: true

require 'base64'
require 'json'
require_relative 'image_safety'
require_relative 'zip_writer'
require_relative 'xml_helpers'
require_relative 'chart_xml'
require_relative 'slide_xml'

module Molecule
  module Utilities
    module ExportPptx
      # Image validation and decoding for PPTX deck elements.
      module ImageResolver
        DATA_URI_RE = %r{\Adata:image/[\w.+-]+;base64,}i
        MIME_TO_EXT = {
          'image/png' => 'png', 'image/jpeg' => 'jpeg', 'image/jpg' => 'jpg',
          'image/gif' => 'gif', 'image/webp' => 'webp', 'image/bmp' => 'bmp',
          'image/svg+xml' => 'svg'
        }.freeze

        SRC_MISSING_ERR = 'image element has only `src`, which names a file or a URL. Send the image as `data` ' \
                          'or `buffer`, or pass options.resolveImage to say how a src becomes image bytes: the ' \
                          'export does not read files or fetch URLs on its own.'
        UNSNIFFABLE_ERR = 'could not tell the image format of the resolved `src`: its bytes are not PNG, JPEG, GIF, ' \
                          'WebP, BMP or SVG. Return image bytes, or set the element’s mimeType.'

        module_function

        def resolve(element, resolve_image)
          src, data, buf = extract_sources(element)
          validate_source_count([src, data, buf])
          return from_src(src, element, resolve_image) unless src.nil?
          return from_data_uri(data) unless data.nil?

          from_buffer(buf, XmlHelpers.fetch(element, :mimeType) || 'image/png')
        end

        def extract_sources(element)
          [XmlHelpers.fetch(element, :src), XmlHelpers.fetch(element, :data), XmlHelpers.fetch(element, :buffer)]
        end

        def validate_source_count(sources)
          present = sources.count { |val| !val.nil? }
          raise StandardError, 'image element requires one of: src, data, buffer' if present.zero?
          raise StandardError, 'image element accepts only one of: src, data, buffer' if present > 1
        end

        def from_src(src, element, resolve_image)
          raise StandardError, SRC_MISSING_ERR unless resolve_image

          resolved = resolve_image.call(src, element)
          return from_resolved_string(resolved) if resolved.is_a?(String)

          from_resolved_bytes(resolved, element)
        end

        def from_resolved_string(resolved)
          normalized = normalize_data_uri(resolved)
          unless DATA_URI_RE.match?(normalized)
            raise TypeError, 'resolveImage must return image bytes or an image data URI'
          end

          from_data_uri(normalized)
        end

        def from_resolved_bytes(resolved, element)
          raw = resolved.to_s.b
          mime_opt = XmlHelpers.fetch(element, :mimeType)
          ImageSafety.assert_safe_image_format(bytes: raw.byteslice(0, 64), mimeType: mime_opt)
          mime = ImageSafety.sniff_image_mime(raw.byteslice(0, 256)) || mime_opt
          raise StandardError, UNSNIFFABLE_ERR unless mime

          { bytes: raw, ext: ext_for_mime(mime) }
        end

        def from_data_uri(value)
          normalized = normalize_data_uri(value)
          comma = normalized.index(',')
          b64 = comma ? normalized[(comma + 1)..] : ''
          mime = normalized[/\Adata:([^;,]+)/, 1]
          head_bytes = Base64.decode64(b64[0, 128].to_s)
          ImageSafety.assert_safe_image_format(bytes: head_bytes, mimeType: mime)
          { bytes: Base64.decode64(b64).b, ext: ext_for_mime(mime || 'image/png') }
        end

        def from_buffer(buffer, mime)
          raw = buffer.to_s.b
          ImageSafety.assert_safe_image_format(bytes: raw.byteslice(0, 64), mimeType: mime)
          { bytes: raw, ext: ext_for_mime(mime) }
        end

        def normalize_data_uri(value)
          value.start_with?('data:') ? value : "data:#{value}"
        end

        def ext_for_mime(mime)
          MIME_TO_EXT.fetch(mime.to_s.downcase, 'png')
        end
      end

      # Stateful deck-to-PPTX OOXML archive assembler.
      class DeckBuilder
        PPTX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
        ILLEGAL_FILENAME = %r{[\x00-\x1f\x7f<>:"/\\|?*]+}

        def self.sanitize_filename(name)
          cleaned = name.to_s.gsub(ILLEGAL_FILENAME, ' ').gsub(/\s+/, ' ').strip
          cleaned = 'deck' if cleaned.empty?
          cleaned = "#{cleaned}.pptx" unless /\.pptx\z/i.match?(cleaned)
          cleaned
        end

        def initialize(deck, options = {})
          @deck = deck
          @options = options || {}
          @resolve_image = XmlHelpers.fetch(@options, :resolveImage)
          @entries = []
          @note_indices = []
          @media_exts = []
          @media_count = 0
          @chart_count = 0
        end

        def build
          slides = validate_slides
          slides.each_with_index { |slide, idx| build_slide(slide, idx + 1) }
          buffer = ZipWriter.build(assemble_entries(slides))
          raw_name = XmlHelpers.fetch(@options, :filename) || XmlHelpers.fetch(@deck, :title) || 'deck'
          { buffer:, filename: self.class.sanitize_filename(raw_name), contentType: PPTX_CONTENT_TYPE }
        end

        private

        def validate_slides
          slides = XmlHelpers.fetch(@deck, :slides)
          raise TypeError, 'exportPptx: deck.slides must be an array' unless @deck.is_a?(Hash) && slides.is_a?(Array)

          slides
        end

        def assemble_entries(slides)
          layout = detect_layout(slides)
          count = slides.length
          package_entries(count, layout) + StaticParts.entries + @entries
        end

        def package_entries(count, layout)
          ct = PackageXml.content_types_xml(count, @note_indices, @chart_count, @media_exts)
          [
            { name: '[Content_Types].xml', data: ct },
            { name: '_rels/.rels', data: PackageXml.root_rels_xml },
            { name: 'docProps/core.xml', data: PackageXml.core_props_xml(@deck) },
            { name: 'docProps/app.xml', data: PackageXml.app_props_xml(@deck, count) },
            { name: 'ppt/presentation.xml', data: PackageXml.presentation_xml(count, layout) },
            { name: 'ppt/_rels/presentation.xml.rels', data: PackageXml.presentation_rels_xml(count) }
          ]
        end

        def detect_layout(slides)
          hint = slides.find { |slide| XmlHelpers.fetch(slide, :layout) }
          hint ? XmlHelpers.fetch(hint, :layout).to_s : 'widescreen'
        end

        def build_slide(slide, index)
          rels = [{ id: 'rId1', type: XmlHelpers::REL_LAYOUT, target: '../slideLayouts/slideLayout1.xml' }]
          xml_parts = (XmlHelpers.fetch(slide, :elements) || []).each_with_index.map do |el, idx|
            render_element(el, idx + 2, rels)
          end
          add_notes(slide, index, rels)
          @entries << { name: "ppt/slides/slide#{index}.xml",
                        data: SlideXml.slide_xml(XmlHelpers.fetch(slide, :background), xml_parts.join) }
          @entries << { name: "ppt/slides/_rels/slide#{index}.xml.rels", data: SlideXml.slide_rels_xml(rels) }
        end

        def add_notes(slide, index, rels)
          notes = XmlHelpers.fetch(slide, :notes)
          return unless notes.is_a?(String) && !notes.empty?

          @note_indices << index
          target = "../notesSlides/notesSlide#{index}.xml"
          rels << { id: "rId#{rels.length + 1}", type: XmlHelpers::REL_NOTES, target: }
          @entries << { name: "ppt/notesSlides/notesSlide#{index}.xml", data: SlideXml.notes_xml(notes) }
          rels_name = "ppt/notesSlides/_rels/notesSlide#{index}.xml.rels"
          @entries << { name: rels_name, data: SlideXml.notes_rels_xml(index) }
        end

        def render_element(element, shape_id, rels)
          case XmlHelpers.fetch(element, :kind).to_s
          when 'text' then SlideXml.text_xml(element, shape_id)
          when 'shape' then GraphicXml.shape_xml(element, shape_id)
          when 'image' then render_image(element, shape_id, rels)
          when 'chart' then render_chart(element, shape_id, rels)
          else raise StandardError, "Unknown element kind: #{JSON.generate(element)}"
          end
        end

        def render_image(element, shape_id, rels)
          img = ImageResolver.resolve(element, @resolve_image)
          @media_count += 1
          @media_exts << img[:ext]
          rel_id = "rId#{rels.length + 1}"
          rels << { id: rel_id, type: XmlHelpers::REL_IMAGE, target: "../media/image#{@media_count}.#{img[:ext]}" }
          @entries << { name: "ppt/media/image#{@media_count}.#{img[:ext]}", data: img[:bytes] }
          GraphicXml.image_xml(element, shape_id, rel_id)
        end

        def render_chart(element, shape_id, rels)
          @chart_count += 1
          rel_id = "rId#{rels.length + 1}"
          rels << { id: rel_id, type: XmlHelpers::REL_CHART, target: "../charts/chart#{@chart_count}.xml" }
          @entries << { name: "ppt/charts/chart#{@chart_count}.xml", data: ChartXml.build(element) }
          GraphicXml.chart_frame_xml(element, shape_id, rel_id)
        end
      end
    end
  end
end
