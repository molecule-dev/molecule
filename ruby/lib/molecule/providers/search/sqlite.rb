# frozen_string_literal: true

require_relative 'base'
require_relative 'sqlite_query'
require_relative '../../database'
require_relative '../../analytics'

module Molecule
  module Providers
    module Search
      # Keep the FTS5 index synchronized even when writers bypass the search facade.
      class Sqlite
        include Results

        def create_index(name, schema = nil)
          docs, fts = tables(name)
          content = expression(schema&.dig(:searchableFields))
          Database.with_transaction do
            Database.query("CREATE TABLE IF NOT EXISTS #{docs} (rowid INTEGER PRIMARY KEY,id TEXT NOT NULL UNIQUE," \
                           "document TEXT NOT NULL CHECK(json_type(document)='object'))")
            Database.query("CREATE VIRTUAL TABLE IF NOT EXISTS #{fts} USING fts5(content)")
            triggers(docs, fts, content)
          end
          nil
        end

        def delete_index(name)
          Database.with_transaction { tables(name).each { |table| Database.query("DROP TABLE IF EXISTS #{table}") } }
          nil
        end

        def index(name, id, document)
          sql = "INSERT INTO #{tables(name).first}(id,document) VALUES (?,?) " \
                'ON CONFLICT(id) DO UPDATE SET document=excluded.document'
          Database.query(sql, [id, JSON.generate(document)])
          nil
        end

        def bulk_index(name, documents)
          errors = {}
          Database.with_transaction do
            documents.each do |item|
              index(name, item[:id], item[:document])
            rescue StandardError => e
              Molecule::Analytics.track_bond_failure(bond: 'search-sqlite', operation: 'bulkIndex', error: e)
              errors[item[:id]] = 'SQLite rejected the document.'
            end
          end
          { indexed: documents.length - errors.size, failed: errors.size, errors: }
        end

        def get_document(name, id)
          text = Database.query("SELECT document FROM #{tables(name).first} WHERE id=?", [id]).dig(:rows, 0, 'document')
          JSON.parse(text) if text
        end

        def delete(name, id) = bulk_delete(name, [id])

        def bulk_delete(name, ids)
          return if ids.empty?

          sql = "DELETE FROM #{tables(name).first} WHERE id IN (SELECT value FROM json_each(?))"
          Database.query(sql, [JSON.generate(ids)])
          nil
        end

        def suggest(name, text, options = nil)
          limit = integer(options&.dig(:limit) || 10, 0, 'limit')
          return [] if text.strip.empty? || limit.zero?

          fields = options&.dig(:fields)
          values = fields ? [JSON.generate(fields)] : []
          sql = SqliteQuery.suggestion(*tables(name), fields)
          Database.query(sql, values + [SqliteQuery.expression(text), limit])[:rows]
        end

        private

        def tables(name)
          key = name.encode('UTF-16LE').unpack1('H*')
          ["molecule_search_docs_#{key}", "molecule_search_fts_#{key}"]
        end

        def validate(page, size)
          integer(page, 1, 'page')
          integer(size, 0, 'perPage')
          integer((page - 1) * size, 0, 'offset')
        end

        def integer(value, minimum, label)
          return value if value.is_a?(Integer) && value.between?(minimum, 9_007_199_254_740_991)

          raise RangeError, "#{label} must be a safe integer of at least #{minimum}"
        end

        def execute(index, query, page, size, marker)
          statement = SqliteQuery.new(*tables(index), query)
          Database.with_transaction do
            hits = statement.hits(marker, size, (page - 1) * size).map { |row| format_hit(row, marker) }
            { hits:, total: statement.total, facets: statement.facets }.compact
          end
        end

        def format_hit(row, marker)
          hit = { id: row['id'], score: row['score'], document: JSON.parse(row['document']) }
          hit[:highlights] = { _content: [highlight(row['snippet'], marker)] } if row['snippet']
          hit
        end

        def expression(fields)
          hex = JSON.generate(fields).unpack1('H*')
          filter = "AND field.key IN (SELECT value FROM json_each(CAST(X'#{hex}' AS TEXT)))" if fields
          <<~SQL
            (SELECT coalesce(group_concat(part.value,' '),'') FROM json_each(new.document) AS field,
              json_each(CASE WHEN field.type='array' THEN field.value ELSE json_array(field.atom) END) AS part
              WHERE field.type IN ('text','array') AND part.type='text' #{filter})
          SQL
        end

        def triggers(docs, fts, content)
          Database.query("CREATE TRIGGER IF NOT EXISTS #{docs}_insert AFTER INSERT ON #{docs} BEGIN " \
                         "INSERT INTO #{fts}(rowid,content) VALUES (new.rowid,#{content}); END")
          Database.query("CREATE TRIGGER IF NOT EXISTS #{docs}_update AFTER UPDATE OF document ON #{docs} BEGIN " \
                         "UPDATE #{fts} SET content=#{content} WHERE rowid=new.rowid; END")
          Database.query("CREATE TRIGGER IF NOT EXISTS #{docs}_delete AFTER DELETE ON #{docs} BEGIN " \
                         "DELETE FROM #{fts} WHERE rowid=old.rowid; END")
        end
      end
    end
  end
end
