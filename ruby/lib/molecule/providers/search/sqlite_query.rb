# frozen_string_literal: true

module Molecule
  module Providers
    module Search
      # Keep the hit, count and facet predicates identical within the read transaction.
      class SqliteQuery
        def self.expression(text)
          words = text.scan(/[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{M}\p{Co}]*/)
          words.empty? ? '""' : words.map { |word| %("#{word}"*) }.join(' ')
        end

        def self.suggestion(docs, fts, fields)
          order = if fields
                    'JOIN json_each(?) AS preferred ON preferred.value=field.key ' \
                      "WHERE field.type='text' ORDER BY preferred.key"
                  else
                    "WHERE field.type='text' AND field.key<>'id' ORDER BY field.id"
                  end
          suggestion_sql(docs, fts, order)
        end

        def self.suggestion_sql(docs, fts, order)
          <<~SQL
            SELECT (SELECT field.value FROM json_each(d.document) AS field #{order} LIMIT 1) AS text,
              -#{fts}.rank AS score FROM #{fts} JOIN #{docs} AS d ON d.rowid=#{fts}.rowid
            WHERE #{fts} MATCH ? AND text IS NOT NULL ORDER BY score DESC,d.id ASC LIMIT ?
          SQL
        end

        def initialize(docs, fts, query)
          @fts = fts
          @from = "FROM #{docs} AS d"
          @query = query
          @values = []
          @conditions = []
          @matching = !query.fetch(:text).strip.empty?
          match if @matching
          query.fetch(:filters, {}).each { |field, value| filter(path(field), value) }
          @from += " WHERE #{@conditions.join(' AND ')}" unless @conditions.empty?
        end

        def hits(marker, limit, offset)
          marker = nil unless @matching
          rank = @matching ? "-#{@fts}.rank" : '0'
          snippet = marker ? ",snippet(#{@fts},0,?,?,' ... ',24) AS snippet" : ''
          sql = "SELECT d.id,d.document,#{rank} AS score#{snippet} #{@from} ORDER BY #{order} LIMIT ? OFFSET ?"
          params = marker ? ["#{marker}[", "#{marker}]"] : []
          fields = Array(@query[:sort]).map { |item| path(item[:field]) }
          Database.query(sql, params + @values + fields + [limit, offset])[:rows]
        end

        def total
          Database.query("SELECT COUNT(*) AS n #{@from}", @values).dig(:rows, 0, 'n')
        end

        def facets
          names = Array(@query[:facets]).uniq
          return if names.empty?

          sql = <<~SQL
            SELECT CASE json_type(bucket) WHEN 'text' THEN json_extract(bucket,'$') ELSE bucket END AS value,
              COUNT(*) AS count FROM (SELECT d.document -> ? AS bucket #{@from})
            WHERE bucket IS NOT NULL AND bucket != 'null'
            GROUP BY value ORDER BY count DESC,value ASC LIMIT 100
          SQL
          names.to_h { |name| [name, Database.query(sql, [path(name), *@values])[:rows]] }
        end

        private

        def path(field) = "$.#{JSON.generate(field.to_s)}"

        def match
          @from += " JOIN #{@fts} ON #{@fts}.rowid=d.rowid"
          @conditions << "#{@fts} MATCH ?"
          @values << self.class.expression(@query[:text])
        end

        def filter(key, value)
          if value.is_a?(Numeric)
            @conditions << "(json_type(d.document,?) IN ('integer','real') AND " \
                           "json_extract(d.document,?)=json_extract(?,'$'))"
            @values.push(key, key, JSON.generate(value))
          else
            @conditions << '(d.document -> ?) = ?'
            @values.push(key, JSON.generate(value))
          end
        end

        def order
          sort = Array(@query[:sort]).map do |entry|
            "json_extract(d.document,?) #{entry[:direction] == 'desc' ? 'DESC' : 'ASC'}"
          end
          sort << 'score DESC' if @matching && sort.empty?
          (sort << 'd.id ASC').join(', ')
        end
      end
    end
  end
end
