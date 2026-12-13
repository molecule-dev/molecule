# frozen_string_literal: true

module Molecule
  module Providers
    module Ocr
      # Post-processing helpers for TeleOCR's OTSL tables and LaTeX formulas.
      module Otsl
        NL = '<nl>'
        FCEL = '<fcel>'
        ECEL = '<ecel>'
        LCEL = '<lcel>'
        UCEL = '<ucel>'
        XCEL = '<xcel>'
        OTSL_TOKENS = [NL, FCEL, ECEL, LCEL, UCEL, XCEL].freeze
        TOKEN_PATTERN = /(#{OTSL_TOKENS.map { |t| Regexp.escape(t) }.join('|')})/
        COL_SPAN_TOKENS = [LCEL, XCEL].freeze
        ROW_SPAN_TOKENS = [UCEL, XCEL].freeze
        CELL_ADVANCE = [FCEL, ECEL, LCEL, UCEL, XCEL].freeze
        HTML_ESCAPE = { '&' => '&amp;', '<' => '&lt;', '>' => '&gt;', '"' => '&quot;', "'" => '&#x27;' }.freeze

        TableCell = Struct.new(:text, :start_row, :end_row, :start_col, :end_col, :row_span, :col_span)

        module_function

        def convert_otsl_to_html(otsl)
          return otsl if otsl.start_with?('<table') && otsl.end_with?('</table>')

          tokens = otsl.scan(TOKEN_PATTERN).flatten
          parts = otsl.split(TOKEN_PATTERN).reject { |part| part.strip.empty? }
          cells, rows = parse_cells(parts, tokens)
          return '' if cells.empty? || rows.empty?

          OtslRenderer.render(cells, rows)
        end

        def format_formula(latex)
          content = latex.strip
          content = content[2..] if content.start_with?('\\[')
          content = content[0...-2] if content.end_with?('\\]')
          content = content.strip
          content.start_with?('$') && content.end_with?('$') ? content : "$$#{content}$$"
        end

        def parse_cells(parts, tokens)
          rows = build_rows(tokens)
          return [[], []] if rows.empty?

          max_cols = rows.map(&:length).max
          rows.each { |row| row << ECEL while row.length < max_cols }
          [extract_cells(parts, rows), rows]
        end

        def build_rows(tokens)
          rows = []
          current = []
          tokens.each do |tok|
            next current << tok unless tok == NL

            rows << current unless current.empty?
            current = []
          end
          current.empty? ? rows : rows.push(current)
        end

        def extract_cells(parts, rows)
          cells = []
          row = 0
          col = 0
          parts.each_with_index do |part, idx|
            cells << build_cell(parts, rows, idx, row, col) if [FCEL, ECEL].include?(part)
            row, col = advance_cursor(part, row, col)
          end
          cells
        end

        def advance_cursor(part, row, col)
          return [row, col + 1] if CELL_ADVANCE.include?(part)
          return [row + 1, 0] if part == NL

          [row, col]
        end

        def build_cell(parts, rows, idx, row, col)
          text, offset = cell_text(parts, idx)
          col_span = compute_col_span(parts[idx + offset].to_s, rows, row, col)
          row_span = compute_row_span(rows, row, col)
          TableCell.new(text, row, row + row_span, col, col + col_span, row_span, col_span)
        end

        def compute_col_span(next_right, rows, row, col)
          1 + (COL_SPAN_TOKENS.include?(next_right) ? count_right(rows, row, col + 1) : 0)
        end

        def compute_row_span(rows, row, col)
          below = rows[row + 1]
          next_bottom = below && col < below.length ? below[col] : ''
          1 + (ROW_SPAN_TOKENS.include?(next_bottom) ? count_down(rows, row + 1, col) : 0)
        end

        def cell_text(parts, idx)
          nxt = parts[idx + 1]
          parts[idx] != ECEL && nxt && !OTSL_TOKENS.include?(nxt) ? [nxt.strip, 2] : ['', 1]
        end

        def count_right(rows, row_idx, col_idx)
          row = rows[row_idx]
          return 0 unless row

          span = 0
          span += 1 while col_idx + span < row.length && COL_SPAN_TOKENS.include?(row[col_idx + span])
          span
        end

        def count_down(rows, row_idx, col_idx)
          span = 0
          while row_idx + span < rows.length && col_idx < rows[row_idx + span].length &&
                ROW_SPAN_TOKENS.include?(rows[row_idx + span][col_idx])
            span += 1
          end
          span
        end
      end

      # Renders parsed OTSL TableCell grids into escaped HTML tables.
      module OtslRenderer
        module_function

        def render(cells, rows)
          grid = build_grid(cells, rows)
          body = grid.each_with_index.map { |row, r_idx| render_row(row, r_idx) }.join
          "<table>#{body}</table>"
        end

        def build_grid(cells, rows)
          width = rows.first.length
          grid = Array.new(rows.length) { Array.new(width) }
          cells.each { |cell| place_cell(grid, cell, rows.length, width) }
          grid
        end

        def place_cell(grid, cell, height, width)
          (cell.start_row...[cell.end_row, height].min).each do |r_idx|
            (cell.start_col...[cell.end_col, width].min).each { |c_idx| grid[r_idx][c_idx] = cell }
          end
        end

        def render_row(row, row_idx)
          tds = row.each_with_index.filter_map do |cell, col_idx|
            render_td(cell) if cell && cell.start_row == row_idx && cell.start_col == col_idx
          end
          "<tr>#{tds.join}</tr>"
        end

        def render_td(cell)
          attrs = +''
          attrs << " rowspan=\"#{cell.row_span}\"" if cell.row_span > 1
          attrs << " colspan=\"#{cell.col_span}\"" if cell.col_span > 1
          "<td#{attrs}>#{escape_html(cell.text.strip)}</td>"
        end

        def escape_html(text)
          text.gsub(/[&<>"']/) { |ch| Otsl::HTML_ESCAPE[ch] }
        end
      end
    end
  end
end
