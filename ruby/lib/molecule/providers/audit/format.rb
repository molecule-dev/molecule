# frozen_string_literal: true

require 'json'
require 'time'

module Molecule
  module Providers
    module Audit
      # Shared CSV/JSON serialization and filtering helpers for audit providers.
      module Format
        CSV_HEADERS = %w[id actor action resource resourceId details ip userAgent timestamp].freeze

        module_function

        def escape_csv(value)
          str = value.to_s
          return %("#{str.gsub('"', '""')}") if /[",\r\n]/.match?(str)

          str
        end

        def to_iso(value)
          return value.getutc.iso8601(3) if value.is_a?(Time)

          Time.parse(value.to_s).getutc.iso8601(3)
        end

        def parse_time(value)
          return value if value.is_a?(Time)

          Time.parse(value.to_s)
        end

        def export_records(records, format)
          return export_json(records) if format.to_s == 'json'

          export_csv(records)
        end

        def export_json(records)
          return '[]' if records.empty?

          items = records.map { |record| serialize_record(record) }
          JSON.pretty_generate(items, indent: '  ', space: ' ', object_nl: "\n", array_nl: "\n")
              .gsub(/\{\s*\}/, '{}')
              .gsub(/\[\s*\]/, '[]')
        end

        def export_csv(records)
          lines = [CSV_HEADERS.join(',')]
          records.each { |record| lines << csv_row(record).join(',') }
          lines.join("\n")
        end

        def csv_row(record)
          [record[:id], record[:actor], record[:action], record[:resource], record[:resourceId] || '',
           record[:details] ? JSON.generate(record[:details]) : '',
           record[:ip] || '', record[:userAgent] || '',
           record[:timestamp].getutc.iso8601(3)].map { |val| escape_csv(val) }
        end

        def serialize_record(record)
          record.merge(timestamp: record[:timestamp].getutc.iso8601(3))
        end

        def fetch_opt(hash, snake, camel)
          return nil unless hash

          hash[camel] || hash[camel.to_s] || hash[snake] || hash[snake.to_s]
        end

        def page_bounds(query_options)
          page = fetch_opt(query_options, :page, :page) || 1
          per_page = fetch_opt(query_options, :per_page, :perPage) || 20
          [page, per_page]
        end
      end
    end
  end
end
