# frozen_string_literal: true

module Molecule
  module Utilities
    module FormulaEngine
      # Cell reference parsing and formatting helpers in A1 notation.
      module References
        REF_RE = /\A\$?([A-Za-z]+)\$?(\d+)\z/
        RANGE_RE = /\A(\$?[A-Za-z]+\$?\d+):(\$?[A-Za-z]+\$?\d+)\z/

        module_function

        def column_letters_to_index(letters)
          total = 0
          letters.upcase.each_byte do |byte|
            code = byte - 64
            raise ArgumentError, "Invalid column letter: #{letters}" unless code.between?(1, 26)

            total = (total * 26) + code
          end
          total - 1
        end

        def column_index_to_letters(index)
          raise ArgumentError, "Invalid column index: #{index}" unless index.is_a?(Integer) && index >= 0

          num = index + 1
          chars = +''
          while num.positive?
            num, rem = (num - 1).divmod(26)
            chars.prepend((65 + rem).chr)
          end
          chars
        end

        def parse_cell_reference(ref)
          match = REF_RE.match(ref.to_s)
          return nil unless match

          row = match[2].to_i - 1
          return nil if row.negative?

          { col: column_letters_to_index(match[1]), row: }
        end

        def parse_cell_range(ref)
          match = RANGE_RE.match(ref.to_s)
          return nil unless match

          first = parse_cell_reference(match[1])
          second = parse_cell_reference(match[2])
          return nil unless first && second

          build_range(first, second)
        end

        def build_range(first, second)
          {
            start: { col: [first[:col], second[:col]].min, row: [first[:row], second[:row]].min },
            end: { col: [first[:col], second[:col]].max, row: [first[:row], second[:row]].max }
          }
        end

        def format_cell_reference(coord)
          "#{column_index_to_letters(coord[:col])}#{coord[:row] + 1}"
        end

        def iterate_range(range, &block)
          return enum_for(__method__, range) unless block

          (range[:start][:row]..range[:end][:row]).each do |row|
            (range[:start][:col]..range[:end][:col]).each do |col|
              block.call({ col:, row: })
            end
          end
        end

        def coord_key(coord)
          "#{coord[:col]},#{coord[:row]}"
        end
      end
    end
  end
end
