# frozen_string_literal: true

require_relative '../../database/guards'

module Molecule
  module Providers
    module DatabaseAlt
      # Shared SQL building blocks matching JS sqlite/duckdb/pglite DataStores.
      module StoreSql
        SAFE_IDENTIFIER = /\A[a-zA-Z_][a-zA-Z0-9_-]*\z/
        MAX_DEFAULT_LIMIT = 10_000
        COMPARISON_OPS = %w[= != > < >= <=].freeze
        ESCAPE_PATTERN = /[%_\\]/

        module_function

        def assert_safe_identifier!(name)
          return if SAFE_IDENTIFIER.match?(name.to_s)

          raise ArgumentError, "Invalid SQL identifier: #{name}"
        end

        def build_order_by(order_by)
          return '' if order_by.nil? || order_by.empty?

          parts = order_by.map do |entry|
            item = entry.transform_keys(&:to_sym)
            assert_safe_identifier!(item[:field])
            dir = item[:direction].to_s.downcase == 'desc' ? 'DESC' : 'ASC'
            %("#{item[:field]}" #{dir})
          end
          "ORDER BY #{parts.join(', ')}"
        end

        def build_select_fields(select)
          return '*' if select.nil? || select.empty?

          select.map do |col|
            assert_safe_identifier!(col)
            %("#{col}")
          end.join(', ')
        end

        def build_limit_offset(options)
          limit = bounded_limit(options[:limit])
          offset = bounded_offset(options[:offset])
          offset.positive? ? "LIMIT #{limit} OFFSET #{offset}" : "LIMIT #{limit}"
        end

        def bounded_limit(raw)
          return MAX_DEFAULT_LIMIT if raw.nil?

          num = Float(raw, exception: false)
          num&.finite? ? num.floor.clamp(0, MAX_DEFAULT_LIMIT) : MAX_DEFAULT_LIMIT
        end

        def bounded_offset(raw)
          return 0 if raw.nil?

          num = Float(raw, exception: false)
          num&.finite? ? [0, num.floor].max : 0
        end

        def escape_ilike(value)
          "%#{value.to_s.gsub(ESCAPE_PATTERN) { |char| "\\#{char}" }}%"
        end

        def check_non_empty_where!(where, action)
          Database::Guards.conditions(where, "#{action}Many")
          return unless where.empty?

          raise ArgumentError,
                "#{action}Many requires at least one WHERE condition to prevent accidental full-table #{action}s"
        end
      end

      # Builds WHERE clauses for either `?` (sqlite/duckdb) or `$N` (pglite) dialects.
      class WhereBuilder
        def initialize(postgres: false, start_index: 1)
          @postgres = postgres
          @param_idx = start_index
          @parts = []
          @values = []
        end

        def build(conditions)
          return { clause: '', values: [] } if conditions.nil? || conditions.empty?

          conditions.each { |cond| append_condition(cond.transform_keys(&:to_sym)) }
          { clause: "WHERE #{@parts.join(' AND ')}", values: @values }
        end

        private

        def append_condition(cond)
          field = cond[:field].to_s
          StoreSql.assert_safe_identifier!(field)
          dispatch_operator(field, cond[:operator].to_s, cond[:value])
        end

        def dispatch_operator(field, operator, value)
          return append_comparison(field, operator, value) if StoreSql::COMPARISON_OPS.include?(operator)
          return append_membership(field, operator, value) if %w[in not_in].include?(operator)
          return append_like(field, operator, value) if %w[like ilike].include?(operator)
          return append_null_check(field, operator) if %w[is_null is_not_null].include?(operator)

          raise ArgumentError,
                "Invalid SQL operator: #{operator}. The operators are lowercase: #{Database::Guards::OPERATORS}."
        end

        def append_comparison(field, operator, value)
          if value.is_a?(Array)
            raise ArgumentError,
                  "'#{operator}' operator takes one value, not a list (field \"#{field}\"); use 'in' for a list"
          end

          @parts << %("#{field}" #{operator} #{next_placeholder})
          @values << value
        end

        def append_membership(field, operator, value)
          unless value.is_a?(Array)
            raise ArgumentError, "'#{operator}' operator requires an array value (field \"#{field}\")"
          end

          return append_pg_membership(field, operator, value) if @postgres

          append_list_membership(field, operator, value)
        end

        def append_pg_membership(field, operator, value)
          expr = operator == 'in' ? "= ANY(#{next_placeholder})" : "!= ALL(#{next_placeholder})"
          @parts << %("#{field}" #{expr})
          @values << value
        end

        def append_list_membership(field, operator, value)
          return @parts << (operator == 'in' ? '1 = 0' : '1 = 1') if value.empty?

          placeholders = value.map { next_placeholder }.join(', ')
          @parts << %("#{field}" #{operator == 'in' ? 'IN' : 'NOT IN'} (#{placeholders}))
          @values.concat(value)
        end

        def append_like(field, operator, value)
          bound = operator == 'ilike' ? StoreSql.escape_ilike(value) : value
          @parts << if @postgres
                      %("#{field}" ILIKE #{next_placeholder} ESCAPE '\\')
                    else
                      %(LOWER("#{field}") LIKE LOWER(#{next_placeholder}) ESCAPE '\\')
                    end
          @values << bound
        end

        def append_null_check(field, operator)
          @parts << %("#{field}" #{operator == 'is_null' ? 'IS NULL' : 'IS NOT NULL'})
        end

        def next_placeholder
          return '?' unless @postgres

          token = "$#{@param_idx}"
          @param_idx += 1
          token
        end
      end
    end
  end
end
