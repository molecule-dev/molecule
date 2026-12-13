# frozen_string_literal: true

require 'strscan'

module Molecule
  module Providers
    module Pdf
      # Value object representing an indirect PDF object reference (e.g. `5 0 R`).
      Ref = Struct.new(:num, :gen)

      # Value object representing a PDF name token (e.g. `/Type`).
      Name = Struct.new(:value)

      # Value object representing a PDF stream with its dictionary and raw bytes.
      Stream = Struct.new(:dict, :data)

      # Recursive-descent parser for PDF syntax objects.
      class ValueParser
        WHITESPACE = /[\s\0]+/
        DELIMITERS = %r{[\s\0()<>\[{\]}/%]}

        def initialize(bytes, pos = 0)
          @scanner = StringScanner.new(bytes.b)
          @scanner.pos = pos
        end

        def pos = @scanner.pos
        def eos? = @scanner.eos?

        def parse_value
          skip_ws
          return nil if @scanner.eos?

          token = next_token
          maybe_ref(token)
        end

        def parse_object_body
          val = parse_value
          skip_ws
          return val unless val.is_a?(Hash) && @scanner.scan(/stream\r?\n/)

          read_stream(val)
        end

        private

        def skip_ws
          loop do
            @scanner.skip(WHITESPACE)
            break unless @scanner.skip(/%[^\r\n]*/)
          end
        end

        def next_token
          return parse_dict if @scanner.scan('<<')
          return parse_hex if @scanner.scan('<')
          return parse_array if @scanner.scan('[')
          return parse_literal if @scanner.scan('(')
          return parse_name if @scanner.scan('/')

          parse_atom
        end

        def maybe_ref(token)
          return token unless token.is_a?(Integer)

          saved = @scanner.pos
          skip_ws
          gen = @scanner.scan(/\d+/)
          return Ref.new(token, gen.to_i) if gen && (skip_ws || true) && @scanner.scan(%r{R(?=[\s\0()<>\[{\]}/%]|\z)})

          @scanner.pos = saved
          token
        end

        def parse_dict
          dict = {}
          loop do
            skip_ws
            break if @scanner.eos? || @scanner.scan('>>')

            key = parse_value
            break unless key.is_a?(Name)

            dict[key.value] = parse_value
          end
          dict
        end

        def parse_array
          items = []
          loop do
            skip_ws
            break if @scanner.eos? || @scanner.scan(']')

            val = parse_value
            break if val.nil? && @scanner.eos?

            items << val
          end
          items
        end

        def parse_name
          raw = @scanner.scan(%r{[^\s\0()<>\[{\]}/%]*}) || ''
          Name.new(raw.gsub(/#([0-9a-fA-F]{2})/) { Regexp.last_match(1).to_i(16).chr })
        end

        def parse_hex
          hex = (@scanner.scan(/[^>]*/) || '').gsub(/\s+/, '')
          @scanner.scan('>')
          hex << '0' if hex.length.odd?
          [hex].pack('H*')
        end

        def parse_literal = LiteralReader.new(@scanner).read
        def parse_atom = (word = @scanner.scan(%r{[^\s\0()<>\[{\]}/%]+})) ? coerce_atom(word) : nil

        def coerce_atom(word)
          return true if word == 'true'
          return false if word == 'false'
          return nil if word == 'null'
          return word.to_i if word.match?(/\A[+-]?\d+\z/)
          return word.to_f if word.match?(/\A[+-]?(?:\d+\.\d*|\.\d+)\z/)

          word
        end

        def read_stream(dict)
          StreamReader.read(@scanner, dict)
        end
      end

      # Slices raw bytes between `stream` and `endstream` markers.
      module StreamReader
        module_function

        def read(scanner, dict)
          data = slice_data(scanner, dict['Length'])
          scanner.skip(/[\r\n]*endstream/)
          Stream.new(dict, data)
        end

        def slice_data(scanner, length)
          start = scanner.pos
          if length.is_a?(Integer) && start + length <= scanner.string.bytesize
            scanner.pos = start + length
            return scanner.string.byteslice(start, length)
          end
          read_until_endstream(scanner, start)
        end

        def read_until_endstream(scanner, start)
          idx = scanner.string.index('endstream', start)
          scanner.pos = idx || scanner.string.bytesize
          idx ? scanner.string.byteslice(start, idx - start).sub(/\r?\n\z/, '') : ''.b
        end
      end

      # Decodes PDF parenthesized literal strings with nested parens and escapes.
      class LiteralReader
        ESCAPES = { 'n' => "\n", 'r' => "\r", 't' => "\t", 'b' => "\b", 'f' => "\f" }.freeze

        def initialize(scanner)
          @scanner = scanner
          @depth = 1
          @out = +''.b
        end

        def read
          while !@scanner.eos? && @depth.positive?
            ch = @scanner.getch
            handle_char(ch)
          end
          @out
        end

        private

        def handle_char(char)
          case char
          when '\\' then read_escape
          when '(' then (@depth += 1) && (@out << char)
          when ')' then close_paren
          else @out << char
          end
        end

        def close_paren
          @depth -= 1
          @out << ')' if @depth.positive?
        end

        def read_escape
          return if @scanner.eos?

          ch = @scanner.getch
          return @scanner.scan("\n") if ch == "\r"
          return if ch == "\n"
          return read_octal(ch) if ch.between?('0', '7')

          @out << ESCAPES.fetch(ch, ch)
        end

        def read_octal(first)
          rest = @scanner.scan(/[0-7]{0,2}/) || ''
          @out << ((first + rest).to_i(8) & 0xff).chr
        end
      end
    end
  end
end
