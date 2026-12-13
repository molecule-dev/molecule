# frozen_string_literal: true

require_relative '../../database/guards'

module Molecule
  module Providers
    module Sql
      # Values are always parameters. Identifiers must pass the same allowlist as npm.
      class Statement
        attr_reader :values

        def initialize(dialect)
          @dialect = dialect
          @values = []
        end

        def identifier(name)
          raise ArgumentError, "Invalid SQL identifier: #{name}" unless /\A[a-zA-Z_][a-zA-Z0-9_-]*\z/.match?(name.to_s)

          quote = @dialect == :mysql ? 96.chr : '"'
          "#{quote}#{name}#{quote}"
        end

        def bind(value)
          @values << (value.is_a?(Hash) || value.is_a?(Array) ? JSON.generate(value) : value)
          @dialect == :postgresql ? "$#{@values.length}" : '?'
        end

        def where(conditions)
          return '' if conditions.empty?

          parts = conditions.map { |item| condition(**item.transform_keys(&:to_sym)) }
          " WHERE #{parts.join(' AND ')}"
        end

        def order(entries)
          return '' if Array(entries).empty?

          fields = entries.map do |item|
            entry = item.transform_keys(&:to_sym)
            direction = entry.fetch(:direction, 'asc').downcase == 'desc' ? 'DESC' : 'ASC'
            "#{identifier(entry[:field])} #{direction}"
          end
          " ORDER BY #{fields.join(', ')}"
        end

        def projection(fields)
          return '*' if Array(fields).empty?

          fields.map { |field| identifier(field) }.join(', ')
        end

        private

        def condition(field:, operator:, value: nil, **)
          key = identifier(field)
          case operator
          when '=', '!=', '>', '<', '>=', '<=' then comparison(key, operator, value, field)
          when 'in', 'not_in' then membership(key, operator, value, field)
          when 'like', 'ilike' then pattern(key, operator, value)
          when 'is_null' then "#{key} IS NULL"
          when 'is_not_null' then "#{key} IS NOT NULL"
          else raise ArgumentError, "Invalid SQL operator: #{operator}. The operators are lowercase: #{Database::Guards::OPERATORS}."
          end
        end

        def comparison(key, operator, value, field)
          if value.is_a?(Array)
            raise ArgumentError,
                  %('#{operator}' operator takes one value, not a list (field "#{field}"); use 'in' for a list)
          end

          "#{key} #{operator} #{bind(value)}"
        end

        def membership(key, operator, values, field)
          unless values.is_a?(Array)
            raise ArgumentError, %('#{operator}' operator requires an array value (field "#{field}"))
          end

          positive = operator == 'in'
          return positive ? '1=0' : '1=1' if values.empty?

          list = values.map { |value| bind(value) }
          "#{key} #{positive ? 'IN' : 'NOT IN'} (#{list.join(', ')})"
        end

        def pattern(key, operator, value)
          value = "%#{value.to_s.gsub(/[%_\\]/) { |char| 92.chr + char }}%" if operator == 'ilike'
          escape = @dialect == :mysql ? 92.chr * 2 : 92.chr
          return "#{key} ILIKE #{bind(value)} ESCAPE '#{escape}'" if @dialect == :postgresql

          "LOWER(#{key}) LIKE LOWER(#{bind(value)}) ESCAPE '#{escape}'"
        end
      end
    end
  end
end
