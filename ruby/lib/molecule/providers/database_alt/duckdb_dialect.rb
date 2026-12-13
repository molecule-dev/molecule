# frozen_string_literal: true

require_relative 'duckdb_index'

module Molecule
  module Providers
    module DatabaseAlt
      # SQL capability declarations, SQL masking, index rewriting, and DDL translation for DuckDB.
      module DuckdbDialect
        DOLLAR_QUOTE = /\A\$([A-Za-z_][A-Za-z0-9_]*)?\$/
        FK_REFERENTIAL_ACTION = /\bON\s+(DELETE|UPDATE)\s+(CASCADE|SET\s+NULL|SET\s+DEFAULT)\b/i
        WORD_CHAR = /[\w$\u0080-\uFFFF]/

        SQL_CAPABILITIES = {
          'fk-referential-action' => {
            support: 'unsupported',
            note: 'DuckDB rejects ON DELETE and ON UPDATE CASCADE, SET NULL and SET DEFAULT at ' \
                  'parse time and has no triggers, so a cascading or nulling delete cannot be ' \
                  'reproduced. Select a database provider that enforces referential actions, or ' \
                  'remove the resource whose schema needs them.'
          },
          'partial-index' => {
            support: 'translated',
            note: 'Applied as a full index on the same columns. The WHERE clause only narrows ' \
                  'which rows the index covers, so query results are identical without it.'
          },
          'unique-partial-index' => {
            support: 'translated',
            note: 'Applied as a UNIQUE index over CASE WHEN <predicate> THEN <column> END for each ' \
                  'indexed column. Rows outside the predicate get NULL keys, which DuckDB keeps ' \
                  'distinct, so exactly the rows PostgreSQL would constrain are constrained.'
          }
        }.freeze

        # Typed binary blob wrapper mirroring @duckdb/node-api's blobValue().
        BlobValue = Data.define(:bytes)

        # Error raised when migration SQL requires a construct DuckDB cannot reproduce.
        class UnsupportedSqlFeatureError < StandardError
          attr_reader :feature, :detail, :source

          def initialize(issue)
            @feature = issue[:feature]
            @detail = issue[:detail]
            @source = issue[:source]
            super(issue[:message])
          end
        end

        # Stateful scanner that blanks comments, literals, and quoted identifier interiors.
        class SqlMasker
          def initialize(text)
            @text = text
            @len = text.length
            @index = 0
            @out = +''
          end

          def mask
            step while @index < @len
            @out
          end

          private

          def step
            start = @index
            char = @text[@index]
            @index += 1
            return if scan_comment?(char, start) || scan_delimited?(char, start)

            @out << char
          end

          def scan_comment?(char, start)
            if char == '-' && @text[@index] == '-'
              scan_line_comment(start)
              true
            elsif char == '/' && @text[@index] == '*'
              scan_block_comment(start)
              true
            end
          end

          def scan_delimited?(char, start)
            if ["'", '"'].include?(char)
              scan_quote(char, start)
              true
            elsif char == '$' && !word_before?(start)
              scan_dollar_quote(start)
              true
            end
          end

          def word_before?(pos) = pos.positive? && WORD_CHAR.match?(@text[pos - 1])

          def scan_line_comment(start)
            @index += 1 while @index < @len && !["\n", "\r"].include?(@text[@index])
            @out << (' ' * (@index - start))
          end

          def scan_block_comment(start)
            @index += 1
            depth = 1
            depth += block_delta while depth.positive? && @index < @len
            @out << (' ' * (@index - start))
          end

          def block_delta
            if @text[@index, 2] == '/*'
              @index += 2
              1
            elsif @text[@index, 2] == '*/'
              @index += 2
              -1
            else
              @index += 1
              0
            end
          end

          def scan_quote(quote_char, start)
            escaped = quote_char == "'" && escaped_prefix?(start)
            advance_quote(quote_char, escaped)
            if quote_char == '"'
              inner = [0, @index - start - 2].max
              @out << '"' << (' ' * inner) << (@index - start > 1 ? '"' : '')
            else
              @out << (' ' * (@index - start))
            end
          end

          def escaped_prefix?(start)
            start.positive? && /[Ee]/.match?(@text[start - 1]) && !word_before?(start - 1)
          end

          def advance_quote(quote_char, escaped)
            while @index < @len
              nxt = @text[@index]
              @index += 1
              if escaped && nxt == '\\'
                @index = [@index + 1, @len].min
              elsif nxt == quote_char
                break unless @text[@index] == quote_char

                @index += 1
              end
            end
          end

          def scan_dollar_quote(start)
            opener = DOLLAR_QUOTE.match(@text[start..])
            return @out << '$' unless opener

            tag = opener[0]
            close = @text.index(tag, start + tag.length)
            @index = close ? close + tag.length : @len
            @out << (' ' * (@index - start))
          end
        end

        module_function

        def mask_sql(text) = SqlMasker.new(text).mask

        def split_sql_statements(sql)
          masked = mask_sql(sql)
          statements = []
          start = 0
          while (idx = masked.index(';', start))
            statements << { text: sql[start..idx], start:, end: idx + 1 }
            start = idx + 1
          end
          statements << { text: sql[start..], start:, end: sql.length } if start < sql.length
          statements
        end

        def split_sql_columns(columns) = DuckdbIndex::Parser.split_sql_columns(columns)
        def parse_create_index_statement(statement) = DuckdbIndex::Parser.parse_create_index_statement(statement)

        def referential_actions_in(statement)
          mask_sql(statement).scan(FK_REFERENTIAL_ACTION).map do |event, what|
            "ON #{event.upcase} #{what.gsub(/\s+/, ' ').upcase}"
          end
        end

        def first_refused_referential_action(sql, source = nil)
          cap = SQL_CAPABILITIES['fk-referential-action']
          return nil if cap && cap[:support] != 'unsupported'

          split_sql_statements(sql).each do |stmt|
            detail = referential_actions_in(stmt[:text]).first
            return build_refusal_issue(detail, stmt[:text].strip, source, cap[:note]) if detail
          end
          nil
        end

        def build_refusal_issue(detail, statement, source, note)
          from = source ? " in #{source}" : ''
          suffix = note ? " — #{note}" : '.'
          { kind: 'unsupported', feature: 'fk-referential-action', detail:, statement:, source:,
            message: "DuckDB cannot apply #{detail}#{from}#{suffix}" }
        end

        def translate_ddl_to_duckdb(sql, source: nil)
          refused = first_refused_referential_action(sql, source)
          raise UnsupportedSqlFeatureError, refused if refused

          DuckdbIndex::Rewriter.replace_jsonb(DuckdbIndex::Rewriter.rewrite_all_indexes(sql))
        end

        def coerce_duckdb_param(value) = DuckdbIndex::Coercion.coerce_duckdb_param(value)
        def normalize_duckdb_rows(rows) = DuckdbIndex::Coercion.normalize_duckdb_rows(rows)
        def parse_json_columns(rows, json_columns) = DuckdbIndex::Coercion.parse_json_columns(rows, json_columns)
      end
    end
  end
end
