# frozen_string_literal: true

require 'json'

module Molecule
  module Providers
    module Reporting
      # Native CSV (with formula neutralization), JSON, and SpreadsheetML (XLSX) exporters.
      module Export
        EMPTY_XLSX = '<?xml version="1.0"?>' \
                     "\n" \
                     '<?mso-application progid="Excel.Sheet"?>' \
                     "\n" \
                     '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" ' \
                     'xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">' \
                     '<Worksheet ss:Name="Report"><Table></Table></Worksheet></Workbook>'

        module_function

        def format(rows, kind)
          case kind.to_s
          when 'csv' then to_csv(rows)
          when 'json' then to_json(rows)
          when 'xlsx' then to_xlsx(rows)
          else raise ArgumentError, "Unsupported export format: #{kind}"
          end
        end

        def escape_csv_field(value)
          return '' if value.nil?

          str = neutralize_formula(value, value.to_s)
          return %("#{str.gsub('"', '""')}") if /[",\r\n]/.match?(str)

          str
        end

        def neutralize_formula(value, str)
          numeric = value.is_a?(Numeric) || (value.is_a?(String) && /\A-?\d+(\.\d+)?\z/.match?(str))
          return "'#{str}" if !numeric && /\A[=+\-@\t\r]/.match?(str)

          str
        end

        def to_csv(rows)
          return '' if rows.empty?

          headers = rows.first.keys.map(&:to_s)
          lines = [headers.map { |header| escape_csv_field(header) }.join(',')]
          rows.each do |row|
            lines << headers.map { |header| escape_csv_field(fetch_cell(row, header)) }.join(',')
          end
          lines.join("\n")
        end

        def to_json(rows)
          return '[]' if rows.empty?

          JSON.pretty_generate(rows, indent: '  ', space: ' ', object_nl: "\n", array_nl: "\n")
              .gsub(/\{\s*\}/, '{}')
              .gsub(/\[\s*\]/, '[]')
        end

        def escape_xml(value)
          return '' if value.nil?

          value.to_s.gsub('&', '&amp;').gsub('<', '&lt;').gsub('>', '&gt;').gsub('"', '&quot;')
        end

        def to_xlsx(rows)
          return EMPTY_XLSX if rows.empty?

          headers = rows.first.keys.map(&:to_s)
          lines = xlsx_preamble + [xlsx_header_row(headers)] + rows.map { |row| xlsx_data_row(row, headers) }
          (lines + ['</Table>', '</Worksheet>', '</Workbook>']).join("\n")
        end

        def xlsx_preamble
          ['<?xml version="1.0"?>',
           '<?mso-application progid="Excel.Sheet"?>',
           '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" ' \
           'xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
           '<Worksheet ss:Name="Report">',
           '<Table>']
        end

        def xlsx_header_row(headers)
          cells = headers.map { |header| %(<Cell><Data ss:Type="String">#{escape_xml(header)}</Data></Cell>) }
          "<Row>#{cells.join}</Row>"
        end

        def xlsx_data_row(row, headers)
          cells = headers.map do |header|
            val = fetch_cell(row, header)
            type = val.is_a?(Numeric) ? 'Number' : 'String'
            %(<Cell><Data ss:Type="#{type}">#{escape_xml(val)}</Data></Cell>)
          end
          "<Row>#{cells.join}</Row>"
        end

        def fetch_cell(row, header)
          row.key?(header) ? row[header] : row[header.to_sym]
        end
      end
    end
  end
end
