# frozen_string_literal: true

require 'json'
require 'uri'

module Molecule
  module Providers
    module Sql
      # Keep each driver's query-result conversion local to its connection.
      class Postgres
        def initialize(url)
          require 'pg'
          @client = PG.connect(url)
          @client.type_map_for_results = PG::BasicTypeMapForResults.new(@client)
          @client.exec("SET statement_timeout = '30s'; SET idle_in_transaction_session_timeout = '60s'")
        end

        def query(text, values)
          response = values.empty? ? @client.exec(text) : @client.exec_params(text, values)
          fields = response.fields.each_with_index.map { |name, i| { name:, dataTypeID: response.ftype(i) } }
          { rows: response.to_a, rowCount: response.cmd_tuples, fields: }
        end

        def script(sql) = @client.exec(sql)
        def close = @client.close
      end

      # Native prepared statements keep values out of the query string.
      class Mysql
        def initialize(url, migration: false)
          require 'mysql2'
          uri = URI(url)
          flags = Mysql2::Client::FOUND_ROWS
          flags |= Mysql2::Client::MULTI_STATEMENTS if migration
          @client = Mysql2::Client.new(host: uri.host, port: uri.port || 3306, username: decode(uri.user),
                                       password: decode(uri.password), database: decode(uri.path.delete_prefix('/')),
                                       flags:)
          @client.query("SET SESSION sql_mode=CONCAT(@@sql_mode, ',ANSI_QUOTES')") if migration
        end

        def query(text, values)
          if values.empty? && %w[BEGIN COMMIT ROLLBACK].include?(text)
            @client.query(text)
            return { rows: [], rowCount: 0 }
          end

          statement = @client.prepare(text)
          result = statement.execute(*values)
          rows = result ? result.to_a : []
          { rows:, rowCount: result ? rows.size : statement.affected_rows }
        ensure
          statement&.close
        end

        def script(sql)
          @client.query(sql)
          @client.store_result while @client.next_result
        end

        def close = @client.close

        private

        def decode(value) = value && URI::DEFAULT_PARSER.unescape(value)
      end

      # SQLite keeps in-memory databases on a single shared connection.
      class Sqlite
        def initialize(path)
          require 'sqlite3'
          @client = SQLite3::Database.new(path, results_as_hash: true)
          @client.busy_timeout(5000)
          @client.execute('PRAGMA foreign_keys = ON')
        end

        def query(text, values)
          if values.empty? && %w[BEGIN COMMIT ROLLBACK].include?(text)
            @client.query(text)
            return { rows: [], rowCount: 0 }
          end

          statement = @client.prepare(text)
          results = statement.execute(values.map { |value| convert(value) })
          rows = results.to_a
          { rows:, rowCount: statement.column_count.positive? ? rows.size : @client.changes }
        ensure
          statement&.close
        end

        def script(sql) = @client.execute_batch(sql)
        def close = @client.close

        private

        def convert(value)
          case value
          when true then 1
          when false then 0
          else value
          end
        end
      end
    end
  end
end
