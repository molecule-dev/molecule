# frozen_string_literal: true

require 'securerandom'
require_relative 'pool'
require_relative 'statement'

module Molecule
  module Providers
    module Sql
      # Shared SQL store helpers to keep Store concise.
      module StoreHelpers
        private

        def guard(where, action)
          Database::Guards.conditions(where, "#{action}Many(table, where)")
          return unless where.empty?

          raise ArgumentError,
                "#{action}Many requires at least one WHERE condition to prevent accidental full-table #{action}s"
        end

        def pagination(options)
          limit = Float(options[:limit], exception: false)
          offset = Float(options[:offset], exception: false)
          size = limit&.finite? ? limit.floor.clamp(0, 10_000) : 10_000
          start = offset&.finite? ? [0, offset.floor].max : 0
          " LIMIT #{size} OFFSET #{start}"
        end

        def by_id(id) = [{ field: 'id', operator: '=', value: id }]

        def attributes(table, data)
          attrs = data.transform_keys(&:to_s)
          attrs['id'] = SecureRandom.uuid if attrs['id'].nil? && id_column?(table)
          attrs
        end

        def id_column?(table)
          return @id_cache[table] if @id_cache.key?(table)

          @id_cache[table] = !@pool.query(id_query, [table])[:rows].empty?
        end

        def invalid_uuid_error?(error)
          return false unless @pool.dialect == :postgresql && error.respond_to?(:result)

          error.result&.result_error_field(PG::PG_DIAG_SQLSTATE) == '22P02'
        end

        def id_query
          case @pool.dialect
          when :sqlite
            "SELECT 1 FROM pragma_table_info(?) WHERE name='id' AND NOT (pk = 1 AND UPPER(type) = 'INTEGER')"
          when :mysql
            'SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() ' \
            "AND table_name=? AND column_name='id'"
          else
            'SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() ' \
            "AND table_name=$1 AND column_name='id'"
          end
        end

        def update(table, where, data, id)
          statement = Statement.new(@pool.dialect)
          pairs = data.map { |key, value| "#{statement.identifier(key)} = #{statement.bind(value)}" }
          sql = "UPDATE #{statement.identifier(table)} SET #{pairs.join(', ')}#{statement.where(where)}"
          mutate(statement, sql, id.nil? ? nil : table, id)
        end

        def mutate(statement, sql, table = nil, id = nil)
          returning = table && @pool.dialect != :mysql
          result = @pool.query(returning ? "#{sql} RETURNING *" : sql, statement.values)
          row = returning ? result[:rows].first : (find_by_id(table, id) if table && id)
          { data: row, affected: result[:rowCount] }
        end
      end

      # The same portable operations work with three native parameterized drivers.
      class Store
        include StoreHelpers

        def initialize(pool)
          @pool = pool
          @id_cache = {}
        end

        def find_by_id(table, id)
          find_one(table, by_id(id))
        rescue StandardError => e
          return nil if invalid_uuid_error?(e)

          raise
        end

        def find_one(table, where)
          Database::Guards.conditions(where, 'findOne(table, where)')
          find_many(table, where:, limit: 1).first
        end

        def find_many(table, options = {})
          Database::Guards.options(options)
          select_rows(table, options.transform_keys(&:to_sym))
        end

        def select_rows(table, options)
          statement = Statement.new(@pool.dialect)
          select = statement.projection(options[:select])
          query = "SELECT #{select} FROM #{statement.identifier(table)}"
          query += statement.where(options.fetch(:where, [])) + statement.order(options[:orderBy])
          @pool.query(query + pagination(options), statement.values)[:rows]
        end

        private :select_rows

        def count(table, where = [])
          Database::Guards.conditions(where, 'count(table, where)')
          statement = Statement.new(@pool.dialect)
          sql = "SELECT COUNT(*) AS n FROM #{statement.identifier(table)}#{statement.where(where)}"
          @pool.query(sql, statement.values)[:rows].first.fetch('n').to_i
        end

        def create(table, data)
          statement = Statement.new(@pool.dialect)
          attrs = attributes(table, data)
          fields = statement.projection(attrs.keys)
          values = attrs.values.map { |value| statement.bind(value) }
          sql = "INSERT INTO #{statement.identifier(table)} (#{fields}) VALUES (#{values.join(', ')})"
          mutate(statement, sql, table, attrs['id'])
        end

        def update_by_id(table, id, data)
          if data.empty?
            row = find_by_id(table, id)
            return { data: row, affected: row ? 1 : 0 }
          end

          update(table, by_id(id), data, id)
        rescue StandardError => e
          return { data: nil, affected: 0 } if invalid_uuid_error?(e)

          raise
        end

        def update_many(table, where, data)
          guard(where, 'update')
          update(table, where, data, nil)
        end

        def delete_by_id(table, id)
          delete_many(table, by_id(id))
        rescue StandardError => e
          return { data: nil, affected: 0 } if invalid_uuid_error?(e)

          raise
        end

        def delete_many(table, where)
          guard(where, 'delete')
          statement = Statement.new(@pool.dialect)
          sql = "DELETE FROM #{statement.identifier(table)}#{statement.where(where)}"
          mutate(statement, sql)
        end
      end
    end
  end
end
