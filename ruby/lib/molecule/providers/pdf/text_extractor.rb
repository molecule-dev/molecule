# frozen_string_literal: true

require_relative 'document'

module Molecule
  module Providers
    module Pdf
      # Parses ToUnicode CMap streams for font glyph-to-UTF-8 decoding.
      module CMapParser
        module_function

        def parse(raw)
          map = {}
          parse_bfchar(raw, map)
          parse_bfrange(raw, map)
          map
        end

        def parse_bfchar(raw, map)
          raw.scan(/beginbfchar(.*?)endbfchar/m).flatten.each do |block|
            block.scan(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/).each do |src, dst|
              map[src.to_i(16)] = hex_to_utf8(dst)
            end
          end
        end

        def parse_bfrange(raw, map)
          raw.scan(/beginbfrange(.*?)endbfrange/m).flatten.each do |block|
            block.scan(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/).each do |a, b, start|
              fill_range(map, a.to_i(16), b.to_i(16), start.to_i(16))
            end
          end
        end

        def fill_range(map, from_code, to_code, target)
          return if to_code - from_code > 4096

          (from_code..to_code).each_with_index do |code, idx|
            map[code] = [target + idx].pack('U')
          end
        end

        def hex_to_utf8(hex)
          bytes = [hex].pack('H*')
          bytes.force_encoding(Encoding::UTF_16BE).encode(Encoding::UTF_8, invalid: :replace, undef: :replace)
        rescue Encoding::Error
          ''
        end
      end

      # Extracts readable plain text from a single PDF page content stream.
      class PageTextExtractor
        def initialize(doc, page)
          @doc = doc
          @page = page
          @cmaps = load_cmaps
          @current_cmap = nil
          @lines = []
          @current = +''
          @last_y = nil
        end

        def extract
          raw = @doc.page_content_bytes(@page)
          parser = ValueParser.new(raw, 0)
          operands = []
          until parser.eos?
            tok = parser.parse_value
            break if tok.nil? && parser.eos?

            process_token(tok, operands)
          end
          flush_line
          @lines.join("\n")
        end

        private

        def load_cmaps
          fonts = @doc.resolve(@page[:resources]['Font'])
          return {} unless fonts.is_a?(Hash)

          fonts.each_with_object({}) do |(name, ref), out|
            dict = @doc.resolve(ref)
            next unless dict.is_a?(Hash) && dict['ToUnicode']

            stream = @doc.resolve(dict['ToUnicode'])
            out[name] = CMapParser.parse(Codec.inflate_stream(stream)) if stream.is_a?(Stream)
          end
        end

        def process_token(tok, operands)
          return operands << tok unless tok.is_a?(String) && operator?(tok)

          dispatch_operator(tok, operands)
          operands.clear
        end

        def operator?(tok)
          %w[BT ET Tf Td TD Tm T* Tj TJ ' "].include?(tok)
        end

        def dispatch_operator(operator, ops)
          case operator
          when 'Tf' then select_font(ops)
          when 'Td', 'TD' then move_relative(ops)
          when 'Tm' then move_matrix(ops)
          when 'T*' then flush_line
          else dispatch_text_operator(operator, ops)
          end
        end

        def dispatch_text_operator(operator, ops)
          case operator
          when 'Tj' then emit_string(ops.last)
          when 'TJ' then emit_tj_array(ops.last)
          when "'", '"'
            flush_line
            emit_string(ops.last)
          end
        end

        def select_font(ops)
          name = ops.first
          @current_cmap = name.is_a?(Name) ? @cmaps[name.value] : nil
        end

        def move_relative(ops)
          dy = ops[1].to_f
          flush_line if dy.abs > 1.0 && !@current.empty?
          @last_y = (@last_y || 0.0) + dy
        end

        def move_matrix(ops)
          y = ops[5].to_f
          flush_line if @last_y && (y - @last_y).abs > 1.0 && !@current.empty?
          @last_y = y
        end

        def flush_line
          return if @current.empty?

          @lines << @current.dup
          @current.clear
        end

        def emit_string(str)
          return unless str.is_a?(String)

          @current << decode_glyphs(str)
        end

        def emit_tj_array(arr)
          return unless arr.is_a?(Array)

          arr.each do |item|
            if item.is_a?(String) then emit_string(item)
            elsif item.is_a?(Numeric) && item <= -120 then @current << ' ' unless @current.end_with?(' ')
            end
          end
        end

        def decode_glyphs(bytes)
          return Codec.decode_string(bytes) unless @current_cmap && !@current_cmap.empty?

          bytes.bytes.map { |b| @current_cmap[b] || b.chr(Encoding::WINDOWS_1252).encode(Encoding::UTF_8) }.join
        end
      end
    end
  end
end
