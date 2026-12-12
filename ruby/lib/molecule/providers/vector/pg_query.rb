# frozen_string_literal: true

require 'json'

module Molecule
  module Providers
    module Vector
      # Bind filter fields, values, embeddings and limits separately from SQL.
      class PgQuery
        DISTANCES = { 'cosine' => '<=>', 'inner_product' => '<#>', 'euclidean' => '<->' }.freeze
        OPERATORS = { 'eq' => '=', 'ne' => '!=', 'gt' => '>', 'gte' => '>=', 'lt' => '<', 'lte' => '<=' }.freeze

        attr_reader :sql, :values

        def initialize(table, metric, vector, options)
          @values = [JSON.generate(vector)]
          distance = "embedding #{DISTANCES.fetch(metric)} $1"
          filters = Array(options[:filter]).map { |item| condition(item) }
          where = filters.empty? ? '' : "WHERE #{filters.join(' AND ')}"
          limit = bind(self.class.clamp(options[:topK]))
          @sql = "SELECT id,embedding::text,metadata,content,#{distance} AS distance FROM #{table} " \
                 "#{where} ORDER BY #{distance} LIMIT #{limit}"
        end

        def self.clamp(value)
          number = Float(value, exception: false)
          number&.finite? && number >= 1 ? [number.floor, 10_000].min : 10
        end

        private

        def bind(value)
          @values << value
          "$#{@values.size}"
        end

        def condition(item)
          field = bind(item.fetch(:field).gsub(/[^a-zA-Z0-9_]/, '_'))
          path = "(metadata->>#{field}::text)"
          operator = item.fetch(:operator)
          value = item.fetch(:value)
          return inclusion(path, value) if operator == 'in'

          comparison = OPERATORS.fetch(operator) { raise %(Unsupported filter operator: "#{operator}") }
          path += '::numeric' unless %w[eq ne].include?(operator)
          "#{path} #{comparison} #{bind(value.to_s)}"
        end

        def inclusion(path, values)
          return 'FALSE' if values.empty?

          keys = values.map { |value| bind(value.to_s) }
          "#{path} IN (#{keys.join(', ')})"
        end
      end
    end
  end
end
