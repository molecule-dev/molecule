# frozen_string_literal: true

require 'fileutils'
require 'json'
require 'uri'
require 'time'
require_relative 'dialect'
require_relative 'mysql_ddl'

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
          return command(text) if values.empty? && %w[BEGIN COMMIT ROLLBACK].include?(text)

          text, values = Dialect.convert(text, values, mysql: true)
          return text_query(text) if values.empty?

          prepared_query(text, values)
        end

        def script(sql)
          @client.query('SET FOREIGN_KEY_CHECKS=0')
          @client.query(MysqlDdl.translate(sql))
          @client.store_result while @client.next_result
        ensure
          @client.query('SET FOREIGN_KEY_CHECKS=1')
        end

        def close = @client.close

        private

        def text_query(text)
          result = @client.query(text)
          rows = result ? result.to_a : []
          fields = result ? result.fields.map { |name| { name: } } : []
          { rows:, rowCount: result ? rows.size : @client.affected_rows, fields: }
        end

        def prepared_query(text, values)
          statement = @client.prepare(text)
          result = statement.execute(*values.map { |v| MysqlDdl.coerce_param(v) })
          rows = result ? result.to_a : []
          fields = result ? result.fields.map { |name| { name: } } : []
          { rows:, rowCount: result ? rows.size : statement.affected_rows, fields: }
        ensure
          statement&.close
        end

        def command(text)
          @client.query(text)
          { rows: [], rowCount: 0 }
        end

        def decode(value) = value && URI::DEFAULT_PARSER.unescape(value)
      end

      # SQLite keeps in-memory databases on a single shared connection.
      class Sqlite
        def initialize(path, wal_mode: true, foreign_keys: true)
          require 'sqlite3'
          FileUtils.mkdir_p(File.dirname(path)) unless path == ':memory:' || path.start_with?('file:')
          @client = SQLite3::Database.new(path, results_as_hash: true)
          @client.busy_timeout(5000)
          @client.execute('PRAGMA journal_mode = WAL') if wal_mode && path != ':memory:'
          @client.execute('PRAGMA foreign_keys = ON') if foreign_keys
        end

        def query(text, values)
          text, values = Dialect.convert(text, values)
          statement = @client.prepare(text)
          results = statement.execute(values.map { |value| convert(value) })
          rows = normalize(results.to_a, statement)
          { rows:, rowCount: statement.column_count.positive? ? rows.size : @client.changes }
        ensure
          statement&.close
        end

        def script(sql) = @client.execute_batch(Dialect.sqlite_ddl(sql))
        def close = @client.close

        private

        def normalize(rows, statement)
          statement.columns.zip(statement.types).each do |name, type|
            rows.each { |row| row[name] = normalize_value(type.to_s.upcase, row[name]) }
          end
          rows
        end

        def normalize_value(type, value)
          return !value.zero? if %w[BOOLEAN BOOL].include?(type) && value.is_a?(Numeric)
          return parse(value) if %w[JSON JSONB].include?(type) && value.is_a?(String)

          value
        end

        def parse(value)
          JSON.parse(value)
        rescue JSON::ParserError
          value
        end

        def convert(value)
          case value
          when Hash, Array then JSON.generate(value)
          when Time then value.getutc.iso8601(3)
          when true then 1
          when false then 0
          else value
          end
        end
      end
    end
  end
end
