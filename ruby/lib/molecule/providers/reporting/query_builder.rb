# frozen_string_literal: true

require 'json'

module Molecule
  module Providers
    module Reporting
      # Filter clause builder producing $N parameterized SQL predicates.
      module FilterBuilder
        SIMPLE_OPS = { 'eq' => '=', 'neq' => '!=', 'gt' => '>', 'gte' => '>=',
                       'lt' => '<', 'lte' => '<=', 'like' => 'LIKE' }.freeze

        module_function

        def build(filters, param_offset, alias_map = nil)
          state = { conditions: [], params: [], idx: param_offset }
          filters.each { |filter| append_filter(filter, alias_map, state) }
          { clause: state[:conditions].join(' AND '), params: state[:params], next_offset: state[:idx] }
        end

        def append_filter(filter, alias_map, state)
          field = fetch(filter, :field).to_s
          col = alias_map&.fetch(field, nil) || %("#{QueryBuilder.sanitize_identifier(field)}")
          operator = fetch(filter, :operator).to_s
          value = fetch(filter, :value)
          dispatch_operator(col, operator, value, state)
        end

        def dispatch_operator(col, operator, value, state)
          return append_simple(col, SIMPLE_OPS[operator], value, state) if SIMPLE_OPS.key?(operator)

          case operator
          when 'in' then append_list(col, 'IN', value, state)
          when 'notIn' then append_list(col, 'NOT IN', value, state)
          when 'between' then append_between(col, value, state)
          else raise %(Unsupported filter operator: "#{operator}")
          end
        end

        def append_simple(col, sql_op, value, state)
          state[:conditions] << "#{col} #{sql_op} $#{state[:idx]}"
          state[:params] << value
          state[:idx] += 1
        end

        def append_list(col, keyword, values, state)
          placeholders = values.each_index.map { |offset| "$#{state[:idx] + offset}" }.join(', ')
          state[:conditions] << "#{col} #{keyword} (#{placeholders})"
          state[:params].concat(values)
          state[:idx] += values.length
        end

        def append_between(col, pair, state)
          state[:conditions] << "#{col} BETWEEN $#{state[:idx]} AND $#{state[:idx] + 1}"
          state[:params].push(pair[0], pair[1])
          state[:idx] += 2
        end

        def fetch(hash, key) = hash.key?(key) ? hash[key] : hash[key.to_s]
      end

      # Internal SQL fragment helpers for aggregate and time-series builders.
      module QueryFragments
        AGG_FUNCS = { 'count' => 'COUNT', 'sum' => 'SUM', 'avg' => 'AVG',
                      'min' => 'MIN', 'max' => 'MAX' }.freeze

        module_function

        def aggregate_expr(field, func)
          col = field == '*' ? '*' : %("#{QueryBuilder.sanitize_identifier(field)}")
          return "COUNT(DISTINCT #{col})" if func == 'countDistinct'

          "#{AGG_FUNCS.fetch(func)}(#{col})"
        end

        def build_aggregate_core(query_spec)
          dims = fetch(query_spec, :dimensions) || []
          select = dims.map { |dim| %("#{QueryBuilder.sanitize_identifier(dim)}") }
          select.concat(fetch(query_spec, :measures).map { |m| QueryBuilder.build_measure_expression(m) })
          state = { sql: %(SELECT #{select.join(', ')} FROM "#{table_name(query_spec)}"), params: [], idx: 1 }
          apply_aggregate_clauses(state, query_spec, dims)
        end

        def apply_aggregate_clauses(state, query_spec, dims)
          append_clause(state, 'WHERE', fetch(query_spec, :filters))
          unless dims.empty?
            grouped = dims.map { |dim| %("#{QueryBuilder.sanitize_identifier(dim)}") }.join(', ')
            state[:sql] += " GROUP BY #{grouped}"
          end
          having = fetch(query_spec, :having)
          append_clause(state, 'HAVING', having, QueryBuilder.build_measure_alias_map(fetch(query_spec, :measures)))
          state
        end

        def append_clause(state, keyword, filters, alias_map = nil)
          return unless filters && !filters.empty?

          built = FilterBuilder.build(filters, state[:idx], alias_map)
          state[:sql] += " #{keyword} #{built[:clause]}"
          state[:params].concat(built[:params])
          state[:idx] = built[:next_offset]
        end

        def date_trunc_expr(query_spec)
          interval = QueryBuilder.assert_safe_interval(fetch(query_spec, :interval))
          %(date_trunc('#{interval}', "#{date_field_name(query_spec)}"))
        end

        def time_series_where(query_spec)
          state = { conds: [], params: [], idx: 1 }
          filters = fetch(query_spec, :filters)
          append_ts_filters(state, filters) if filters && !filters.empty?
          append_bound(state, date_field_name(query_spec), '>=', fetch_either(query_spec, :startDate, :start_date))
          append_bound(state, date_field_name(query_spec), '<=', fetch_either(query_spec, :endDate, :end_date))
          [state[:conds].join(' AND '), state[:params]]
        end

        def append_ts_filters(state, filters)
          built = FilterBuilder.build(filters, state[:idx])
          state[:conds] << built[:clause]
          state[:params].concat(built[:params])
          state[:idx] = built[:next_offset]
        end

        def append_bound(state, field, operator, value)
          return unless value

          state[:conds] << %("#{field}" #{operator} $#{state[:idx]})
          state[:params] << value
          state[:idx] += 1
        end

        def table_name(query_spec) = QueryBuilder.sanitize_identifier(fetch(query_spec, :table))

        def date_field_name(query_spec)
          QueryBuilder.sanitize_identifier(fetch_either(query_spec, :dateField, :date_field))
        end

        def fetch_either(hash, first, second) = fetch(hash, first) || fetch(hash, second)
        def fetch(hash, key) = hash.key?(key) ? hash[key] : hash[key.to_s]
      end

      # Parameterized SQL query builder for aggregate and time-series reports.
      module QueryBuilder
        ALLOWED_TIME_INTERVALS = %w[hour day week month year].freeze

        module_function

        def sanitize_identifier(name) = name.to_s.gsub(/[^a-zA-Z0-9_]/, '_')

        def assert_safe_interval(interval)
          return interval if ALLOWED_TIME_INTERVALS.include?(interval.to_s)

          raise "Invalid time-series interval: #{JSON.generate(interval)}"
        end

        def build_measure_expression(measure)
          field = QueryFragments.fetch(measure, :field).to_s
          func = QueryFragments.fetch(measure, :function).to_s
          alias_name = sanitize_identifier(QueryFragments.fetch(measure, :alias) || "#{field}_#{func}")
          return %(COUNT(*) AS "#{alias_name}") if field == '*'

          %(#{QueryFragments.aggregate_expr(field, func)} AS "#{alias_name}")
        end

        def build_measure_alias_map(measures)
          measures.each_with_object({}) do |measure, map|
            field = QueryFragments.fetch(measure, :field).to_s
            func = QueryFragments.fetch(measure, :function).to_s
            alias_name = (QueryFragments.fetch(measure, :alias) || "#{field}_#{func}").to_s
            map[alias_name] = QueryFragments.aggregate_expr(field, func)
          end
        end

        def build_filter_clause(filters, param_offset, alias_map = nil)
          FilterBuilder.build(filters, param_offset, alias_map)
        end

        def build_order_by_clause(order_by)
          order_by.map do |entry|
            dir = QueryFragments.fetch(entry, :direction).to_s == 'asc' ? 'ASC' : 'DESC'
            %("#{sanitize_identifier(QueryFragments.fetch(entry, :field))}" #{dir})
          end.join(', ')
        end

        def build_aggregate_sql(query_spec, max_rows)
          state = QueryFragments.build_aggregate_core(query_spec)
          order_by = QueryFragments.fetch_either(query_spec, :orderBy, :order_by)
          state[:sql] += " ORDER BY #{build_order_by_clause(order_by)}" if order_by && !order_by.empty?
          limit = QueryFragments.fetch(query_spec, :limit)
          state[:sql] += " LIMIT $#{state[:idx]}"
          state[:params] << (limit.nil? ? max_rows : limit)
          { sql: state[:sql], params: state[:params] }
        end

        def build_aggregate_count_sql(query_spec)
          dims = QueryFragments.fetch(query_spec, :dimensions)
          if dims && !dims.empty?
            state = QueryFragments.build_aggregate_core(query_spec)
            return { sql: %(SELECT COUNT(*) AS "total" FROM (#{state[:sql]}) AS _counted), params: state[:params] }
          end

          state = { sql: %(SELECT COUNT(*) AS "total" FROM "#{QueryFragments.table_name(query_spec)}"),
                    params: [], idx: 1 }
          QueryFragments.append_clause(state, 'WHERE', QueryFragments.fetch(query_spec, :filters))
          { sql: state[:sql], params: state[:params] }
        end

        def build_time_series_sql(query_spec)
          date_expr = QueryFragments.date_trunc_expr(query_spec)
          measures = QueryFragments.fetch(query_spec, :measures).map { |m| build_measure_expression(m) }
          sql = %(SELECT #{([%(#{date_expr} AS "date")] + measures).join(', ')} ) +
                %(FROM "#{QueryFragments.table_name(query_spec)}")
          where, params = QueryFragments.time_series_where(query_spec)
          sql += " WHERE #{where}" unless where.empty?
          { sql: "#{sql} GROUP BY #{date_expr} ORDER BY #{date_expr} ASC", params: }
        end
      end
    end
  end
end
