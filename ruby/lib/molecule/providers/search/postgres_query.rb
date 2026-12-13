# frozen_string_literal: true

module Molecule
  module Providers
    module Search
      # Bind JSON keys as text and choose sort casts solely from the declared schema.
      class PostgresQuery
        CASTS = { 'number' => '::double precision', 'date' => '::timestamptz', 'boolean' => '::boolean' }.freeze
        MATCH = 'to_tsquery($1,$2)'

        def initialize(pool, table, config, query, types)
          @pool = pool
          @table = table
          @query = query
          @types = types
          text = tokens(query.fetch(:text))
          @values = text.empty? ? [] : [config, text]
          @rank = text.empty? ? '0' : "ts_rank(search_vector,#{MATCH})"
          @where = conditions(text)
        end

        def hits(page, size, marker)
          values = @values.dup
          order = ordering(values)
          headline = headline_sql(values, marker)
          sql = "SELECT id,document,#{@rank} AS score#{headline} FROM #{@table} WHERE #{@where} " \
                "ORDER BY #{order} LIMIT $#{values.size + 1} OFFSET $#{values.size + 2}"
          @pool.query(sql, values + [size, (page - 1) * size])[:rows]
        end

        def total
          @pool.query("SELECT COUNT(*) AS n FROM #{@table} WHERE #{@where}", @values)[:rows].first.fetch('n').to_i
        end

        def facets
          names = Array(@query[:facets])
          return if names.empty?

          names.to_h { |name| [name, distribution(name)] }
        end

        private

        def distribution(name)
          sql = "SELECT document->>$#{@values.size + 1}::text AS value,COUNT(*) AS count FROM #{@table} " \
                "WHERE #{@where} GROUP BY 1 ORDER BY 2 DESC,1 ASC LIMIT 100"
          @pool.query(sql, @values + [name])[:rows].filter_map do |row|
            { value: row['value'], count: row['count'].to_i } if row['value']
          end
        end

        def tokens(text)
          text.split.map do |word|
            escaped = word.gsub(/[\\']/) { |char| char * 2 }
            "'#{escaped}':*"
          end.join(' & ')
        end

        def conditions(text)
          clauses = [text.empty? ? '1=1' : "search_vector @@ #{MATCH}"]
          @query.fetch(:filters, {}).each do |field, value|
            @values.push(field.to_s, value)
            clauses << "document->>$#{@values.size - 1}::text = $#{@values.size}"
          end
          clauses.join(' AND ')
        end

        def ordering(values)
          entries = Array(@query[:sort])
          return 'score DESC,id ASC' if entries.empty?

          fields = entries.map do |entry|
            field = entry[:field]
            values << field
            direction = entry[:direction] == 'asc' ? 'ASC' : 'DESC'
            "(document->>$#{values.size}::text)#{CASTS[@types[field]]} #{direction}"
          end
          (fields << 'id ASC').join(',')
        end

        def headline_sql(values, marker)
          return '' if !marker || @rank == '0'

          values << "StartSel=#{marker}[, StopSel=#{marker}]"
          ", ts_headline($1,content,#{MATCH},$#{values.size}) AS headline"
        end
      end
    end
  end
end
