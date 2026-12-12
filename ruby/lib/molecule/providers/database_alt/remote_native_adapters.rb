# frozen_string_literal: true

require 'uri'
require_relative 'remote_target'

module Molecule
  module Providers
    module DatabaseAlt
      # Native sqlite3 gem wrapper exposing the better-sqlite3 statement shape.
      class NativeSqliteAdapter
        # Prepared statement wrapper matching better-sqlite3 reader/all/run/columns.
        class PreparedStatement
          def initialize(db, sql)
            @db = db
            @sql = sql
            @stmt = db.prepare(sql)
            @columns = nil
          end

          def reader? = @stmt.column_count.positive?
          alias reader reader?

          def columns
            @columns ||= read_columns
          end

          def all(*params)
            rows = @stmt.execute(params).to_a
            @columns = read_columns
            rows
          ensure
            @stmt.close
          end

          def run(*params)
            @stmt.execute(params).to_a
            { changes: @db.changes }
          ensure
            @stmt.close
          end

          private

          def read_columns
            @stmt.columns.zip(@stmt.types).map { |name, type| { name:, type: } }
          end
        end

        def initialize(file, readonly: false)
          require 'sqlite3'
          @db = SQLite3::Database.new(file, results_as_hash: true, readonly:)
        rescue LoadError
          raise RemoteCore::RemoteDbError.new('driver-not-installed',
                                              "SQLite driver 'sqlite3' is not installed — add it to project gems")
        end

        def prepare(sql) = PreparedStatement.new(@db, sql)
        def close = @db.close
      end

      # Native pg gem wrapper exposing the pg.Pool shape expected by PgClient.
      class NativePgPool
        # Checked-out connection delegating to a PG::Connection.
        class ClientHandle
          def initialize(conn) = @conn = conn

          def query(sql, params = nil)
            res = params && !params.empty? ? @conn.exec_params(sql, params) : @conn.exec(sql)
            fields = res.fields.each_with_index.map { |name, idx| { name:, dataTypeID: res.ftype(idx) } }
            { rows: res.to_a, rowCount: res.cmd_tuples, fields: }
          end

          def release = nil
        end

        def initialize(config)
          require 'pg'
          @conn = PG.connect(config[:connectionString])
          @conn.type_map_for_results = PG::BasicTypeMapForResults.new(@conn)
          @handle = ClientHandle.new(@conn)
        rescue LoadError
          raise RemoteCore::RemoteDbError.new('driver-not-installed',
                                              "Postgres driver 'pg' is not installed — add it to project gems")
        end

        def connect = @handle
        def query(sql, params = nil) = @handle.query(sql, params)
        def end = @conn.close
      end

      # Native mysql2 gem wrapper exposing the mysql2/promise Pool shape expected by MysqlClient.
      class NativeMysqlPool
        def initialize(config)
          require 'mysql2'
          @client = Mysql2::Client.new(connection_params(config[:uri]))
        rescue LoadError
          raise RemoteCore::RemoteDbError.new('driver-not-installed',
                                              "MySQL driver 'mysql2' is not installed — add it to project gems")
        end

        def query(sql, params = nil)
          return text_query(sql) if params.nil? || params.empty?

          prepared_query(sql, params)
        end

        def end = @client.close

        private

        def connection_params(raw_uri)
          uri = URI(raw_uri)
          { host: uri.host, port: uri.port || 3306, username: decode(uri.user),
            password: decode(uri.password), database: decode(uri.path.delete_prefix('/')) }
        end

        def text_query(sql)
          res = @client.query(sql)
          res ? [res.to_a, res.fields.map { |name| { name: } }] : [{ affectedRows: @client.affected_rows }, []]
        end

        def prepared_query(sql, params)
          stmt = @client.prepare(sql)
          res = stmt.execute(*params)
          res ? [res.to_a, res.fields.map { |name| { name: } }] : [{ affectedRows: stmt.affected_rows }, []]
        ensure
          stmt&.close
        end

        def decode(val) = val && URI::DEFAULT_PARSER.unescape(val)
      end
    end
  end
end
