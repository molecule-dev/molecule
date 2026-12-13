# frozen_string_literal: true

module Molecule
  module Providers
    module Vector
      # Keep the registry and collection schema compatible with the upstream pgvector tables.
      module PgSchema
        private

        def setup
          @client.exec('CREATE EXTENSION IF NOT EXISTS vector')
          @client.exec(<<~SQL)
            CREATE TABLE IF NOT EXISTS #{@registry} (name TEXT PRIMARY KEY, dimension INTEGER NOT NULL,
              metric TEXT NOT NULL DEFAULT 'cosine',created_at TIMESTAMPTZ NOT NULL DEFAULT now())
          SQL
        end

        def table(name)
          identifier = @prefix + name.gsub(/[^a-zA-Z0-9_]/, '_')
          raise ArgumentError, 'Vector table name exceeds 63 bytes' if identifier.bytesize > 63

          "#{@schema}.#{@client.quote_ident(identifier)}"
        end

        def info(name)
          @client.exec_params("SELECT name,dimension,metric FROM #{@registry} WHERE name=$1", [name]).first
        end

        def check_dimension(row, dimension)
          return if row.fetch('dimension').to_i == dimension

          raise %(Collection "#{row['name']}" already exists with dimension #{row['dimension']}, not #{dimension})
        end

        def create_table(db, relation, dimension, index)
          db.exec(<<~SQL)
            CREATE TABLE #{relation} (id TEXT PRIMARY KEY, embedding vector(#{dimension}) NOT NULL,
              metadata JSONB,content TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
              updated_at TIMESTAMPTZ NOT NULL DEFAULT now())
          SQL
          db.exec("CREATE INDEX ON #{relation} USING hnsw (embedding #{index})")
          db.exec("CREATE INDEX ON #{relation} USING gin (metadata jsonb_path_ops)")
        end
      end
    end
  end
end
