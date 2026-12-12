# frozen_string_literal: true

require 'time'
require 'zlib'
require_relative 'value_parser'

module Molecule
  module Providers
    module Pdf
      # Decodes PDF binary strings and dates into Ruby UTF-8 strings and Time values.
      module Codec
        module_function

        def decode_string(raw)
          return nil unless raw.is_a?(String)
          return decode_utf16be(raw.byteslice(2..)) if raw.b.start_with?("\xFE\xFF".b)
          return decode_utf16le(raw.byteslice(2..)) if raw.b.start_with?("\xFF\xFE".b)

          raw.dup.force_encoding(Encoding::WINDOWS_1252).encode(Encoding::UTF_8, invalid: :replace, undef: :replace)
        end

        def decode_utf16be(bytes)
          bytes.dup.force_encoding(Encoding::UTF_16BE).encode(Encoding::UTF_8, invalid: :replace, undef: :replace)
        end

        def decode_utf16le(bytes)
          bytes.dup.force_encoding(Encoding::UTF_16LE).encode(Encoding::UTF_8, invalid: :replace, undef: :replace)
        end

        def parse_date(raw)
          str = decode_string(raw)
          return nil unless str

          match = str.match(/\AD:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:([Zz])|([+-])(\d{2})'?(\d{2})?'?)?/)
          return nil unless match

          build_time(match)
        rescue ArgumentError
          nil
        end

        def build_time(match)
          parts = (1..6).map { |idx| match[idx]&.to_i || (idx <= 3 ? 1 : 0) }
          offset = parse_offset(match)
          Time.new(*parts, offset).utc
        end

        def parse_offset(match)
          return '+00:00' unless match[8]

          "#{match[8]}#{match[9] || '00'}:#{match[10] || '00'}"
        end

        def inflate_stream(stream)
          return stream.data unless stream.is_a?(Stream)

          filters = Array(stream.dict['Filter']).map { |f| f.is_a?(Name) ? f.value : f.to_s }
          return stream.data unless filters.include?('FlateDecode')

          Zlib::Inflate.inflate(stream.data)
        rescue Zlib::Error
          stream.data
        end

        def escape_literal(text)
          text.to_s.gsub('\\', '\\\\').gsub('(', '\\(').gsub(')', '\\)').gsub("\r", '\\r').gsub("\n", '\\n')
        end
      end

      # Helper routines for parsing PDF object streams and metadata dictionaries.
      module DocumentHelpers
        TEXT_KEYS = { title: 'Title', author: 'Author', subject: 'Subject',
                      creator: 'Creator', producer: 'Producer' }.freeze
        DEFAULT_BOX = [0, 0, 595.28, 841.89].freeze

        module_function

        def expand_objstm(stream, objects)
          raw = Codec.inflate_stream(stream)
          first = stream.dict['First'].to_i
          header = ValueParser.new(raw, 0)
          pairs = Array.new(stream.dict['N'].to_i) { [header.parse_value, header.parse_value] }
          pairs.each { |num, off| load_embedded(objects, raw, first, num, off) }
        end

        def load_embedded(objects, raw, first, num, offset)
          return unless num.is_a?(Integer) && offset.is_a?(Integer)

          objects[num] ||= ValueParser.new(raw, first + offset).parse_value
        end

        def build_metadata(doc, info)
          meta = { pageCount: doc.page_count }
          TEXT_KEYS.each { |sym, pdf_key| meta[sym] = Codec.decode_string(doc.resolve(info[pdf_key])) }
          meta[:creationDate] = Codec.parse_date(doc.resolve(info['CreationDate']))
          meta[:modificationDate] = Codec.parse_date(doc.resolve(info['ModDate']))
          meta
        end
      end

      # Parses PDF binary bytes into objects, pages, streams, and metadata.
      class Document
        attr_reader :objects, :trailer

        def initialize(bytes)
          @bytes = bytes.b
          raise ArgumentError, 'Invalid PDF: missing %PDF header' unless @bytes.include?('%PDF-'.b)

          @objects = {}
          @trailer = {}
          parse_all
        end

        def resolve(val)
          val.is_a?(Ref) ? @objects[val.num] : val
        end

        def encrypted? = !@trailer['Encrypt'].nil?

        def pages
          root = resolve(@trailer['Root'])
          return fallback_pages unless root.is_a?(Hash)

          tree = resolve(root['Pages'])
          return fallback_pages unless tree.is_a?(Hash)

          collect_pages(tree, nil, nil)
        end

        def page_count = pages.length

        def metadata
          info = resolve(@trailer['Info'])
          DocumentHelpers.build_metadata(self, info.is_a?(Hash) ? info : {})
        end

        def page_content_bytes(page)
          contents = page[:dict]['Contents']
          refs = contents.is_a?(Array) ? contents : [contents].compact
          refs.map { |ref| Codec.inflate_stream(resolve(ref)) }.compact.join("\n".b)
        end

        private

        def parse_all
          scan_indirect_objects
          parse_trailer_dict
          expand_object_streams
        end

        def scan_indirect_objects
          pos = 0
          while (match = @bytes.match(%r{(\d+)\s+(\d+)\s+obj(?=[\s\0()<>\[{\]}/%])}n, pos))
            num = match[1].to_i
            parser = ValueParser.new(@bytes, match.end(0))
            obj = parser.parse_object_body
            @objects[num] = obj
            capture_xref_trailer(obj)
            pos = advance_past_endobj(parser.pos)
          end
        end

        def capture_xref_trailer(obj)
          return unless obj.is_a?(Stream) && obj.dict['Type'] == Name.new('XRef')

          @trailer = obj.dict
        end

        def advance_past_endobj(pos)
          idx = @bytes.index('endobj'.b, pos)
          idx ? idx + 6 : pos + 1
        end

        def parse_trailer_dict
          pos = 0
          while (idx = @bytes.index('trailer'.b, pos))
            parser = ValueParser.new(@bytes, idx + 7)
            dict = parser.parse_value
            @trailer = dict if dict.is_a?(Hash) && dict['Root']
            pos = idx + 7
          end
        end

        def expand_object_streams
          @objects.values.grep(Stream).each do |stream|
            DocumentHelpers.expand_objstm(stream, @objects) if stream.dict['Type'] == Name.new('ObjStm')
          end
        end

        def collect_pages(node, inherited_box, inherited_res)
          box = resolve(node['MediaBox']) || inherited_box || DocumentHelpers::DEFAULT_BOX
          res = resolve(node['Resources']) || inherited_res || {}
          return [{ dict: node, media_box: box, resources: res }] if node['Type'] == Name.new('Page')

          collect_kids(node, box, res)
        end

        def collect_kids(node, box, res)
          Array(resolve(node['Kids'])).flat_map do |kid|
            resolved = resolve(kid)
            resolved.is_a?(Hash) ? collect_pages(resolved, box, res) : []
          end
        end

        def fallback_pages
          @objects.values.select { |o| o.is_a?(Hash) && o['Type'] == Name.new('Page') }
                  .map { |d| { dict: d, media_box: d['MediaBox'] || DocumentHelpers::DEFAULT_BOX, resources: {} } }
        end
      end
    end
  end
end
