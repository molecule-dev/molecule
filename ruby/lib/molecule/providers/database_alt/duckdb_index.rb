# frozen_string_literal: true

require 'json'
require 'time'

module Molecule
  module Providers
    module DatabaseAlt
      # Index parsing, DDL rewriting, and parameter/row coercion helpers for DuckDB.
      module DuckdbIndex
        CREATE_INDEX_HEAD = /
          \A\s*CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?
          (?:"(?:[^"]|"")*"|[A-Za-z_][\w$-]*)\s+ON\s+(?:"(?:[^"]|"")*"|[A-Za-z_][\w$.-]*)\s*
        /ix
        USING_METHOD = /\AUSING\s+([A-Za-z_][A-Za-z0-9_]*)\s*/i
        JSONB_TOKEN = /(?<![\w$])jsonb(?![\w$])/i
        MAX_SAFE_INTEGER = 9_007_199_254_740_991
        MIN_SAFE_INTEGER = -9_007_199_254_740_991

        # Parses CREATE [UNIQUE] INDEX statements (including USING and partial WHERE predicates).
        module Parser
          module_function

          def split_sql_columns(columns)
            masked = DuckdbDialect.mask_sql(columns)
            cuts = column_comma_positions(masked)
            slice_columns(columns, cuts)
          end

          def column_comma_positions(masked)
            depth = 0
            cuts = []
            masked.each_char.with_index do |ch, idx|
              depth += (ch == '(' ? 1 : -1) if ['(', ')'].include?(ch)
              cuts << idx if ch == ',' && depth.zero?
            end
            cuts
          end

          def slice_columns(columns, cuts)
            start = 0
            parts = cuts.map do |idx|
              piece = columns[start...idx].strip
              start = idx + 1
              piece
            end
            (parts << columns[start..].strip).reject(&:empty?)
          end

          def matching_paren(masked, open_at)
            depth = 0
            (open_at...masked.length).each do |idx|
              depth += 1 if masked[idx] == '('
              depth -= 1 if masked[idx] == ')'
              return idx if depth.zero?
            end
            -1
          end

          def parse_create_index_statement(statement)
            masked = DuckdbDialect.mask_sql(statement)
            head = CREATE_INDEX_HEAD.match(masked)
            return nil unless head

            parsed = locate_index_parens(statement, masked, head)
            parsed && build_parsed_index(statement, masked, parsed)
          end

          def locate_index_parens(statement, masked, head)
            open_at, prefix_end = find_open_paren(masked, head)
            return nil unless masked[open_at] == '('

            close_at = matching_paren(masked, open_at)
            return nil if close_at.negative?

            { unique: !head[1].nil?, prefix: "#{statement[0...prefix_end]}(", open_at:, close_at: }
          end

          def find_open_paren(masked, head)
            cursor = head[0].length
            using = USING_METHOD.match(masked[cursor..])
            open_at = using ? cursor + using[0].length : cursor
            [open_at, using ? cursor : open_at]
          end

          def build_parsed_index(statement, masked, info)
            columns = statement[(info[:open_at] + 1)...info[:close_at]]
            after_close = statement[(info[:close_at] + 1)..]
            where_match = /\bWHERE\b/i.match(masked[(info[:close_at] + 1)..])
            return plain_index(info, columns, after_close) unless where_match

            partial_index(statement, info, columns, after_close, where_match)
          end

          def plain_index(info, columns, after_close)
            { unique: info[:unique], prefix: info[:prefix], columns:, afterClose: after_close,
              predicate: nil, afterPredicate: nil, optionsBeforeWhere: '' }
          end

          def partial_index(statement, info, columns, after_close, where_match)
            bounds = predicate_bounds(statement, info[:close_at], where_match)
            { unique: info[:unique], prefix: info[:prefix], columns:, afterClose: after_close,
              predicate: statement[bounds[:start]...bounds[:end]].strip,
              afterPredicate: statement[bounds[:end]..],
              optionsBeforeWhere: statement[(info[:close_at] + 1)...bounds[:opts_end]].strip }
          end

          def predicate_bounds(statement, close_at, where_match)
            pred_start = close_at + 1 + where_match.end(0)
            semi = /;\s*\z/.match(statement)
            pred_end = semi ? semi.begin(0) : statement.length
            { start: pred_start, end: pred_end, opts_end: pred_start - where_match[0].length }
          end
        end

        # Rewrites index statements and JSONB column types for DuckDB compatibility.
        module Rewriter
          module_function

          def rewrite_all_indexes(sql)
            chunks = []
            cursor = 0
            DuckdbDialect.split_sql_statements(sql).each do |stmt|
              chunks << sql[cursor...stmt[:start]] << rewrite_index_statement(stmt[:text])
              cursor = stmt[:end]
            end
            (chunks << sql[cursor..]).join
          end

          def rewrite_index_statement(statement)
            index = Parser.parse_create_index_statement(statement)
            return statement unless index

            ensure_no_index_options!(index)
            format_rewritten_index(index)
          end

          def ensure_no_index_options!(index)
            opts = index[:optionsBeforeWhere]
            return if opts.empty?

            raise "DuckDB: index options are not supported (\"#{opts}\") — " \
                  'remove them from the index or use a database that supports them.'
          end

          def format_rewritten_index(index)
            return "#{index[:prefix]}#{index[:columns]})#{index[:afterClose]}" unless index[:predicate]
            return "#{index[:prefix]}#{index[:columns]})#{index[:afterPredicate]}" unless index[:unique]

            cols = Parser.split_sql_columns(index[:columns]).map do |col|
              "(CASE WHEN (#{index[:predicate]}) THEN (#{col}) END)"
            end
            "#{index[:prefix]}#{cols.join(', ')})#{index[:afterPredicate]}"
          end

          def replace_jsonb(ddl)
            masked = DuckdbDialect.mask_sql(ddl)
            out = +''
            start = 0
            masked.scan(JSONB_TOKEN) do
              match = Regexp.last_match
              out << ddl[start...match.begin(0)] << 'json'
              start = match.end(0)
            end
            out << ddl[start..]
          end
        end

        # Parameter coercion and query row/JSON normalization for DuckDB.
        module Coercion
          module_function

          def coerce_duckdb_param(value)
            return nil if value.nil?
            return DuckdbDialect::BlobValue.new(value.bytes) if binary_string?(value)
            return value if scalar_value?(value)

            coerce_structured_param(value)
          end

          def binary_string?(value) = value.is_a?(String) && value.encoding == Encoding::ASCII_8BIT

          def scalar_value?(value)
            [true, false].include?(value) || value.is_a?(Numeric) || value.is_a?(String)
          end

          def coerce_structured_param(value)
            return value.getutc.iso8601(3) if value.is_a?(Time)
            return JSON.generate(value) if value.is_a?(Hash) || value.is_a?(Array)

            raise ArgumentError,
                  "DuckDB: cannot bind a value of type #{value.class.name.downcase} — pass a string, number, " \
                  'boolean, bigint, Date, Uint8Array, plain object or array.'
          end

          def normalize_duckdb_rows(rows)
            rows.each do |row|
              row.each do |key, value|
                next unless value.is_a?(Integer) && !value.between?(MIN_SAFE_INTEGER, MAX_SAFE_INTEGER)

                row[key] = value.to_s
              end
            end
            rows
          end

          def parse_json_columns(rows, json_columns)
            return rows if json_columns.nil? || json_columns.empty?

            rows.each { |row| parse_row_json(row, json_columns) }
            rows
          end

          def parse_row_json(row, json_columns)
            row.each do |key, value|
              next unless value.is_a?(String) && json_columns.include?(key.to_s.downcase)

              row[key] = parse_json_safe(value)
            end
          end

          def parse_json_safe(value)
            JSON.parse(value)
          rescue JSON::ParserError
            value
          end
        end
      end
    end
  end
end
