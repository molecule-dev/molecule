# frozen_string_literal: true

require 'json'
require 'time'

module Molecule
  module Providers
    module Sql
      # Raised when a PostgreSQL migration uses a DDL construct MySQL cannot represent.
      class UnsupportedSqlFeatureError < StandardError
        attr_reader :feature

        def initialize(feature, message)
          @feature = feature
          super(message)
        end
      end

      # Translates PostgreSQL-dialect DDL and query values for MySQL 8+.
      module MysqlDdl
        UNIQUE_PARTIAL_RE = /CREATE\s+UNIQUE\s+INDEX\b[^;]*\bWHERE\b/i
        ISO_TS_RE = /\A(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:Z|[+-]\d{2}:?\d{2})?\z/
        TYPE_MAP = [
          [/\bTIMESTAMPTZ\b/i, 'DATETIME(3)'],
          [/\bTIMESTAMP\s+WITH\s+TIME\s+ZONE\b/i, 'DATETIME(3)'],
          [/\bJSONB\b/i, 'JSON'],
          [/\bUUID\b/i, 'CHAR(36)'],
          [/\bDOUBLE\s+PRECISION\b/i, 'DOUBLE'],
          [/\bBIGSERIAL\b/i, 'BIGINT AUTO_INCREMENT'],
          [/\bSERIAL\b/i, 'INT AUTO_INCREMENT'],
          [/\bgen_random_uuid\(\)/i, '(UUID())']
        ].freeze

        module_function

        def translate(sql)
          if UNIQUE_PARTIAL_RE.match?(sql)
            raise UnsupportedSqlFeatureError.new('partial_unique_index',
                                                 'MySQL does not support partial UNIQUE indexes (WHERE clause)')
          end

          TYPE_MAP.reduce(sql.dup) { |out, (pattern, replacement)| out.gsub(pattern, replacement) }
        end

        def coerce_param(value)
          case value
          when Time then value.getutc.strftime('%Y-%m-%d %H:%M:%S.%L')
          when Hash, Array then JSON.generate(value)
          when String then coerce_string(value)
          else value
          end
        end

        def coerce_string(value)
          return value unless ISO_TS_RE.match?(value)

          Time.iso8601(value).getutc.strftime('%Y-%m-%d %H:%M:%S.%L')
        rescue ArgumentError
          value
        end

        def normalize_rows(rows, fields)
          return rows unless fields

          bool_cols = fields.select { |f| f[:type] == :tiny && f[:length] == 1 }.map { |f| f[:name] }
          return rows if bool_cols.empty?

          rows.each { |row| normalize_bools(row, bool_cols) }
          rows
        end

        def normalize_bools(row, cols)
          cols.each { |col| row[col] = !row[col].zero? if row[col].is_a?(Integer) }
        end
      end
    end
  end
end
