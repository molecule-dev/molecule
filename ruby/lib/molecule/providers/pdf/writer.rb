# frozen_string_literal: true

require 'time'
require_relative 'document'

module Molecule
  module Providers
    module Pdf
      # Standard PDF Type1 fonts mapped by resource name.
      STANDARD_FONTS = {
        'Helvetica' => 'F1',
        'Helvetica-Bold' => 'F2',
        'Helvetica-Oblique' => 'F3',
        'Helvetica-BoldOblique' => 'F4',
        'Times-Roman' => 'F5',
        'Times-Bold' => 'F6',
        'Times-Italic' => 'F7',
        'Times-BoldItalic' => 'F8',
        'Courier' => 'F9',
        'Courier-Bold' => 'F10',
        'Courier-Oblique' => 'F11',
        'Courier-BoldOblique' => 'F12'
      }.freeze

      # Low-level PDF 1.4 binary builder with exact xref offsets.
      class Writer
        def initialize
          @objects = []
          @offsets = []
          @body = +"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n".b
        end

        def reserve_id
          @objects << nil
          @offsets << nil
          @objects.length
        end

        def set_object(id, content)
          @objects[id - 1] = content.b
          id
        end

        def add_object(content)
          id = reserve_id
          set_object(id, content)
        end

        def add_stream(bytes, extra_dict = '')
          raw = bytes.b
          dict = "<< /Length #{raw.bytesize}#{extra_dict} >>"
          add_object("#{dict}\nstream\n#{raw}\nendstream")
        end

        def serialize(root_id:, info_id: nil)
          write_objects
          xref_offset = @body.bytesize
          write_xref
          write_trailer(root_id, info_id, xref_offset)
          @body
        end

        private

        def write_objects
          @objects.each_with_index do |content, idx|
            @offsets[idx] = @body.bytesize
            @body << "#{idx + 1} 0 obj\n#{content}\nendobj\n".b
          end
        end

        def write_xref
          @body << "xref\n0 #{@objects.length + 1}\n0000000000 65535 f \n".b
          @offsets.each { |off| @body << format("%010d 00000 n \n", off).b }
        end

        def write_trailer(root_id, info_id, xref_offset)
          info_part = info_id ? " /Info #{info_id} 0 R" : ''
          @body << "trailer\n<< /Size #{@objects.length + 1} /Root #{root_id} 0 R#{info_part} >>\n".b
          @body << "startxref\n#{xref_offset}\n%%EOF\n".b
        end
      end

      # Builds, merges, and watermarks PDF documents in pure Ruby.
      module Manipulator
        module_function

        def build_document(pages_spec, info: {})
          writer = Writer.new
          catalog_id = writer.reserve_id
          pages_id = writer.reserve_id
          font_dict = register_standard_fonts(writer)
          page_ids = pages_spec.map { |spec| emit_page(writer, pages_id, font_dict, spec) }
          finish_document(writer, catalog_id, pages_id, page_ids, info)
        end

        def register_standard_fonts(writer)
          entries = STANDARD_FONTS.map do |base_font, alias_name|
            id = writer.add_object("<< /Type /Font /Subtype /Type1 /BaseFont /#{base_font} >>")
            "/#{alias_name} #{id} 0 R"
          end
          "<< #{entries.join(' ')} >>"
        end

        def emit_page(writer, pages_id, font_dict, spec)
          content_id = writer.add_stream(spec.fetch(:content))
          gs_part = build_ext_gstate(writer, spec[:opacity])
          box = spec.fetch(:media_box).map { |n| format_num(n) }.join(' ')
          writer.add_object(
            "<< /Type /Page /Parent #{pages_id} 0 R /MediaBox [#{box}] " \
            "/Resources << /Font #{font_dict}#{gs_part} >> /Contents #{content_id} 0 R >>"
          )
        end

        def build_ext_gstate(writer, opacity)
          return '' unless opacity

          val = format_num(opacity)
          gs_id = writer.add_object("<< /Type /ExtGState /ca #{val} /CA #{val} >>")
          " /ExtGState << /GS1 #{gs_id} 0 R >>"
        end

        def finish_document(writer, catalog_id, pages_id, page_ids, info)
          kids = page_ids.map { |id| "#{id} 0 R" }.join(' ')
          writer.set_object(pages_id, "<< /Type /Pages /Kids [#{kids}] /Count #{page_ids.length} >>")
          writer.set_object(catalog_id, "<< /Type /Catalog /Pages #{pages_id} 0 R >>")
          info_id = emit_info(writer, info)
          writer.serialize(root_id: catalog_id, info_id:)
        end

        def emit_info(writer, info)
          pairs = info.compact.map { |k, v| "/#{k} (#{Codec.escape_literal(v)})" }
          return nil if pairs.empty?

          writer.add_object("<< #{pairs.join(' ')} >>")
        end

        def merge(pdf_buffers)
          all_pages = pdf_buffers.flat_map { |buf| extract_pages_spec(Document.new(buf)) }
          build_document(all_pages, info: { Producer: 'molecule-ruby-pdf' })
        end

        def add_watermark(pdf_buffer, text, options = {})
          doc = Document.new(pdf_buffer)
          opts = Watermark.params(options || {})
          specs = extract_pages_spec(doc).map { |spec| Watermark.apply(spec, text, opts) }
          build_document(specs, info: Watermark.preserve_info(doc.metadata))
        end

        def extract_pages_spec(doc)
          doc.pages.map { |page| { media_box: page[:media_box], content: remap_page_stream(doc, page) } }
        end

        def remap_page_stream(doc, page)
          raw = doc.page_content_bytes(page)
          fonts = doc.resolve(page[:resources]['Font'])
          return raw unless fonts.is_a?(Hash)

          fonts.each_with_object(raw.dup) do |(key, ref), stream|
            target = STANDARD_FONTS[font_base_name(doc.resolve(ref))] || 'F1'
            stream.gsub!(%r{/#{Regexp.escape(key)}(?=[\s\0/\[(])}, "/#{target}")
          end
        end

        def font_base_name(font_dict)
          name = font_dict.is_a?(Hash) ? font_dict['BaseFont'] : nil
          name.is_a?(Name) ? name.value : 'Helvetica'
        end

        def format_num(value)
          num = value.to_f
          return num.to_i.to_s if num == num.to_i

          format('%.4f', num).sub(/0+\z/, '').sub(/\.\z/, '')
        end
      end

      # Builds rotated, translucent PDF text watermark overlays and preserves Info metadata.
      module Watermark
        module_function

        def params(raw_opts)
          opts = raw_opts.transform_keys(&:to_sym)
          parsed = parse_color(opts[:color] || 'rgba(0, 0, 0, 0.15)')
          {
            size: (opts[:fontSize] || 48).to_f, angle: (opts[:rotation] || -45).to_f,
            opacity: parsed[:opacity] * (opts[:opacity] || 0.15).to_f, color: parsed
          }
        end

        def apply(spec, text, opts)
          box = spec[:media_box]
          overlay = stream(text, box[2].to_f - box[0].to_f, box[3].to_f - box[1].to_f, opts)
          { media_box: box, content: "#{spec[:content]}\n#{overlay}", opacity: opts[:opacity] }
        end

        def stream(text, width, height, opts)
          mat = matrix_str(text, width, height, opts)
          col = color_str(opts[:color])
          size = Manipulator.format_num(opts[:size])
          "q /GS1 gs #{col} rg BT /F1 #{size} Tf #{mat} Tm (#{Codec.escape_literal(text)}) Tj ET Q"
        end

        def matrix_str(text, width, height, opts)
          rad = opts[:angle] * Math::PI / 180.0
          cos_v = Math.cos(rad)
          sin_v = Math.sin(rad)
          cx, cy = center_origin(text, width, height, opts[:size])
          [cos_v, sin_v, -sin_v, cos_v, cx, cy].map { |val| Manipulator.format_num(val) }.join(' ')
        end

        def center_origin(text, width, height, size)
          [(width - (text.length * size * 0.5)) / 2.0, (height - size) / 2.0]
        end

        def color_str(color)
          [color[:r], color[:g], color[:b]].map { |val| Manipulator.format_num(val) }.join(' ')
        end

        def parse_color(color)
          str = color.to_s
          rgba = str.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/)
          return parse_rgba(rgba) if rgba

          hex = str.match(/\A#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})\z/)
          return parse_hex(hex) if hex

          { r: 0.0, g: 0.0, b: 0.0, opacity: 0.15 }
        end

        def parse_rgba(match)
          { r: match[1].to_i / 255.0, g: match[2].to_i / 255.0, b: match[3].to_i / 255.0,
            opacity: match[4] ? match[4].to_f : 1.0 }
        end

        def parse_hex(match)
          { r: match[1].to_i(16) / 255.0, g: match[2].to_i(16) / 255.0, b: match[3].to_i(16) / 255.0, opacity: 1.0 }
        end

        def preserve_info(meta)
          {
            Title: meta[:title], Author: meta[:author], Subject: meta[:subject],
            Creator: meta[:creator], Producer: meta[:producer],
            CreationDate: format_pdf_date(meta[:creationDate]),
            ModDate: format_pdf_date(meta[:modificationDate])
          }
        end

        def format_pdf_date(time) = time.is_a?(Time) ? time.utc.strftime('D:%Y%m%d%H%M%SZ') : nil
      end
    end
  end
end
