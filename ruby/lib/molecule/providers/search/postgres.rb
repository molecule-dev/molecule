# frozen_string_literal: true

require_relative 'base'
require_relative 'postgres_query'
require_relative '../../database'

module Molecule
  module Providers
    module Search
      # PostgreSQL full-text search on the application's bonded pool.
      class Postgres
        include Results

        def initialize(prefix: 'search_', config: 'english', gin: true)
          @prefix = prefix
          @config = config
          @gin = gin
          @meta = table('schema_meta')
        end

        def create_index(name, schema = nil)
          relation = table(name)
          schema_change do
            Database.query("CREATE TABLE IF NOT EXISTS #{relation} (id TEXT PRIMARY KEY,document JSONB NOT NULL," \
                           "search_vector TSVECTOR,content TEXT NOT NULL DEFAULT '')")
            Database.query("ALTER TABLE #{relation} ADD COLUMN IF NOT EXISTS content TEXT NOT NULL DEFAULT ''")
            gin_index(name, 'search', 'search_vector') if @gin
            gin_index(name, 'document', 'document')
            save_schema(name, schema[:fields]) if schema && !schema[:fields].empty?
          end
          nil
        end

        def delete_index(name)
          schema_change do
            Database.query("DROP TABLE IF EXISTS #{table(name)}")
            Database.query("DELETE FROM #{@meta} WHERE table_name=$1", [identifier(name)]) if metadata?
          end
          nil
        end

        def index(name, id, document)
          sql = "INSERT INTO #{table(name)} (id,document,search_vector,content) " \
                'VALUES ($1,$2,to_tsvector($3,$4),$4) ON CONFLICT (id) DO UPDATE SET document=$2,' \
                'search_vector=EXCLUDED.search_vector,content=$4'
          Database.query(sql, [id, JSON.generate(document), @config, content(document)])
          nil
        end

        def bulk_index(name, documents)
          errors = {}
          documents.each do |item|
            index(name, item[:id], item[:document])
          rescue StandardError => e
            errors[item[:id]] = e.message.lines.first.strip
          end
          { indexed: documents.length - errors.size, failed: errors.size, errors: }
        end

        def get_document(name, id)
          Database.query("SELECT document FROM #{table(name)} WHERE id=$1", [id]).dig(:rows, 0, 'document')
        end

        def delete(name, id)
          Database.query("DELETE FROM #{table(name)} WHERE id=$1", [id])
          nil
        end

        def suggest(name, text, options = nil)
          return [] if text.strip.empty?

          search(name, { text:, perPage: options&.dig(:limit) || 10 })[:hits].map do |hit|
            field = hit[:document].except('id').values.find { |value| value.is_a?(String) }
            { text: field || '', score: hit[:score] }
          end
        end

        private

        def execute(index, query, page, size, marker)
          statement = PostgresQuery.new(Database.pool, table(index), @config, query, field_types(index, query))
          hits = statement.hits(page, size, marker).map do |row|
            hit = { id: row['id'], score: row['score'], document: row['document'] }
            hit[:highlights] = { _content: [highlight(row['headline'], marker)] } if row['headline']
            hit
          end
          { hits:, total: statement.total, facets: statement.facets }.compact
        end

        def field_types(index, query) = query[:sort] && metadata? ? schema(index) : {}

        def content(document)
          document.values.filter_map do |value|
            next value if value.is_a?(String)

            value.grep(String).join(' ') if value.is_a?(Array)
          end.join(' ')
        end

        def identifier(name) = "#{@prefix}#{name}".gsub(/[^a-zA-Z0-9_]/, '_')
        def table(name) = %("#{identifier(name)}")

        def schema_change(&)
          Database.with_transaction do
            Database.query('SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext($1))::text',
                           [identifier('schema_meta')])
            yield
          end
        end

        def metadata?
          Database.query('SELECT to_regclass($1) IS NOT NULL AS present', [@meta]).dig(:rows, 0, 'present')
        end

        def schema(name)
          Database.query("SELECT fields FROM #{@meta} WHERE table_name=$1", [identifier(name)]).dig(:rows, 0,
                                                                                                    'fields') || {}
        end

        def save_schema(name, fields)
          Database.query("CREATE TABLE IF NOT EXISTS #{@meta} (table_name TEXT PRIMARY KEY,fields JSONB NOT NULL)")
          Database.query("INSERT INTO #{@meta} (table_name,fields) VALUES ($1,$2) " \
                         'ON CONFLICT (table_name) DO UPDATE SET fields=$2', [identifier(name), JSON.generate(fields)])
        end

        def gin_index(name, suffix, column)
          key = %("idx_#{identifier(name)}_#{suffix}")
          Database.query("CREATE INDEX IF NOT EXISTS #{key} ON #{table(name)} USING GIN(#{column})")
        end
      end
    end
  end
end
