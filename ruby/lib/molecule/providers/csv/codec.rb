# frozen_string_literal: true

require_relative '../../i18n'

module Molecule
  module Providers
    module Csv
      # Preserve embedded line endings and tolerate a final unterminated quoted field.
      class Parser
        def initialize(delimiter, limit)
          @delimiter = delimiter
          @limit = limit
          @row = []
          @field = +''
          @rows = []
        end

        def parse(text)
          text.delete_prefix("\uFEFF").each_char { |char| consume(char) }
          finish
          @rows
        end

        private

        def consume(char)
          if @quoted
            @quoted = false if char == '"'
            @field << char if @quoted
            @closed = !@quoted
          else
            unquoted(char)
          end
        end

        def unquoted(char)
          case char
          when '"'
            @field << char if @closed
            @quoted = true
          when @delimiter then next_field
          when "\r", "\n" then finish
          else @field << char
          end
          @closed = false
        end

        def next_field
          @row << @field
          @field = +''
        end

        def finish
          next_field
          row = @row
          @row = []
          return if row.all?(&:empty?)

          @headers ? append(row) : @headers = row
        end

        def append(row)
          if @rows.length >= @limit
            raise ArgumentError, "This CSV has more than #{@limit} rows, and was not read past that. " \
                                 'Pass a larger maxImportRows to the provider to import it.'
          end

          @rows << @headers.each_with_index.to_h { |key, index| [key, row[index] || ''] }.except('__proto__')
        end
      end

      # SpreadsheetML uses typed cells. CSV has to guard formula-like strings explicitly.
      module Codec
        XML = { '&' => '&amp;', '<' => '&lt;', '>' => '&gt;', '"' => '&quot;' }.freeze
        PREAMBLE = ['<?xml version="1.0"?>', '<?mso-application progid="Excel.Sheet"?>'].freeze
        WORKBOOK = '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" ' \
                   'xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">'
        SHEET = '<Worksheet ss:Name="Sheet1">'

        module_function

        def parse_csv(text, delimiter = ',', max_rows = Float::INFINITY)
          Parser.new(delimiter, max_rows).parse(text)
        end

        def format_csv(rows, columns = nil, delimiter = ',')
          matrix(rows, columns).map do |row|
            row.map { |value| field(value, delimiter) }.join(delimiter)
          end.join("\n")
        end

        def format_excel(rows, columns = nil)
          return [*PREAMBLE, "#{WORKBOOK}#{SHEET}<Table></Table></Worksheet></Workbook>"].join("\n") if rows.empty?

          content = matrix(rows, columns).map do |row|
            "<Row>#{row.map { |value| cell(value) }.join}</Row>"
          end
          [*PREAMBLE, WORKBOOK, SHEET, '<Table>', *content, '</Table>', '</Worksheet>', '</Workbook>'].join("\n")
        end

        def matrix(rows, columns)
          return [] if rows.empty?

          keys = (columns || rows.first.keys).map(&:to_s)
          [keys, *rows.map { |row| row.transform_keys(&:to_s).values_at(*keys) }]
        end

        def cell(value)
          type = value.is_a?(Numeric) ? 'Number' : 'String'
          text = value.nil? ? '' : I18n.stringify(value)
          %(<Cell><Data ss:Type="#{type}">#{text.gsub(/[&<>"]/, XML)}</Data></Cell>)
        end

        def field(value, delimiter)
          return '' if value.nil?

          text = I18n.stringify(value)
          numeric = value.is_a?(Numeric) || text.match?(/\A-?\d+(\.\d+)?\z/)
          text = "'#{text}" if !numeric && text.match?(/\A[=+@\t\r-]/)
          return text unless text.include?(delimiter) || text.match?(/["\r\n]/)

          %("#{text.gsub('"', '""')}")
        end
      end
    end
  end
end
