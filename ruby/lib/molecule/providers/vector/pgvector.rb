# frozen_string_literal: true

require_relative 'pg_query'
require_relative 'pg_schema'
require_relative 'distance'

module Molecule
  module Providers
    module Vector
      # A connection is leased for an entire batch or DDL transaction.
      class Pgvector
        include Distance
        include PgSchema

        INDEX = { 'cosine' => 'vector_cosine_ops', 'inner_product' => 'vector_ip_ops',
                  'euclidean' => 'vector_l2_ops' }.freeze

        def initialize(url: ENV.fetch('DATABASE_URL'), schema: 'public', prefix: 'mol_vectors_',
                       default_metric: 'cosine')
          require 'pg'
          @lock = Mutex.new
          @client = PG.connect(url)
          @schema = @client.quote_ident(schema)
          @prefix = prefix
          @default = default_metric
          @registry = table('collections')
          setup
        end

        def name = 'pgvector'
        def destroy = @lock.synchronize { @client.close }

        def list_collections
          @lock.synchronize { @client.exec("SELECT name FROM #{@registry} ORDER BY name").column_values(0) }
        end

        def create_collection(name:, dimension:, metric: @default)
          @lock.synchronize do
            current = info(name)
            return check_dimension(current, dimension) if current

            @client.transaction do |db|
              db.exec_params("INSERT INTO #{@registry} (name,dimension,metric) VALUES ($1,$2,$3)",
                             [name, dimension, metric])
              create_table(db, table(name), Integer(dimension), INDEX.fetch(metric))
            end
          end
          nil
        end

        def delete_collection(name)
          @lock.synchronize do
            @client.transaction do |db|
              next unless info(name)

              db.exec("DROP TABLE IF EXISTS #{table(name)}")
              db.exec_params("DELETE FROM #{@registry} WHERE name=$1", [name])
            end
          end
          nil
        end

        def upsert(collection:, records:)
          return if records.empty?

          sql = <<~SQL
            INSERT INTO #{table(collection)} (id,embedding,metadata,content) VALUES ($1,$2,$3,$4)
            ON CONFLICT (id) DO UPDATE SET embedding=EXCLUDED.embedding,metadata=EXCLUDED.metadata,
              content=EXCLUDED.content,updated_at=now()
          SQL
          @lock.synchronize do
            @client.transaction { |db| records.each { |record| db.exec_params(sql, fields(record)) } }
          end
          nil
        end

        def query(collection:, embedding:, **options)
          @lock.synchronize do
            meta = info(collection) || raise(%(Collection "#{collection}" does not exist))
            metric = meta.fetch('metric')
            statement = PgQuery.new(table(collection), metric, embedding, options)
            rows = @client.exec_params(statement.sql, statement.values)
            rank(rows, metric, options[:minScore])
          end
        end

        def fetch(collection:, ids:)
          return [] if ids.empty?

          rows = by_ids("SELECT id,embedding::text,metadata,content FROM #{table(collection)}", ids)
          rows.map { |row| decode(row) }
        end

        def delete(collection:, ids:)
          by_ids("DELETE FROM #{table(collection)}", ids) unless ids.empty?
          nil
        end

        private

        def fields(record)
          [record.fetch(:id), JSON.generate(record.fetch(:embedding)),
           record[:metadata] && JSON.generate(record[:metadata]), record[:content]]
        end

        def decode(row)
          { id: row['id'], embedding: JSON.parse(row['embedding']), content: row['content'],
            metadata: row['metadata'] && JSON.parse(row['metadata']) }.compact
        end

        def rank(rows, metric, minimum)
          rows.filter_map do |row|
            value = score(Float(row.fetch('distance')), metric)
            { record: decode(row), score: value } unless minimum && value < minimum
          end
        end

        def by_ids(sql, ids)
          placeholders = ids.each_index.map { |index| "$#{index + 1}" }
          @lock.synchronize { @client.exec_params("#{sql} WHERE id IN (#{placeholders.join(',')})", ids) }
        end
      end
    end
  end
end
