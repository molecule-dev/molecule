# frozen_string_literal: true

module Molecule
  module Providers
    module Vector
      # In-process collection with atomic batch validation and stable similarity ties.
      class Memory
        Collection = Data.define(:dimension, :metric, :records)
        COMPARE = { 'gt' => :>, 'gte' => :>=, 'lt' => :<, 'lte' => :<= }.freeze

        def initialize
          @collections = {}
          @lock = Mutex.new
        end

        def name = 'memory'

        def create_collection(name:, dimension:, metric: 'cosine')
          @lock.synchronize do
            current = @collections[name] ||= Collection.new(dimension, metric, {})
            return if current.dimension == dimension

            raise %(Collection "#{name}" already exists with dimension #{current.dimension}, ) \
                  "cannot recreate with dimension #{dimension}"
          end
        end

        def list_collections = @lock.synchronize { @collections.keys.sort }
        def delete_collection(name) = @lock.synchronize { @collections.delete(name) }

        def upsert(collection:, records:)
          @lock.synchronize do
            store = lookup(collection)
            batch = records.to_h do |record|
              validate(record, collection, store.dimension)
              [record[:id], copy(record)]
            end
            store.records.merge!(batch)
          end
        end

        def query(collection:, embedding:, **options)
          metric, records = snapshot(collection)
          matches = records.filter_map do |record|
            next unless matches?(record[:metadata], options[:filter])

            score = similarity(metric, embedding, record[:embedding])
            { record: copy(record), score: } unless options[:minScore] && score < options[:minScore]
          end
          matches.sort_by! { |row| -row[:score] }
          matches[...options.fetch(:topK, 10)]
        end

        def fetch(collection:, ids:)
          @lock.synchronize do
            records = @collections[collection]&.records || {}
            ids.filter_map { |id| copy(records[id]) if records[id] }
          end
        end

        def delete(collection:, ids:)
          @lock.synchronize { ids.each { |id| @collections[collection]&.records&.delete(id) } }
          nil
        end

        private

        def snapshot(collection)
          @lock.synchronize do
            store = lookup(collection)
            [store.metric, store.records.values]
          end
        end

        def lookup(name) = @collections.fetch(name) { raise %(Collection "#{name}" does not exist) }

        def validate(record, name, dimension)
          actual = record.fetch(:embedding).length
          return if actual == dimension

          raise %(Embedding for record "#{record[:id]}" has length #{actual}, ) \
                "expected #{dimension} for collection \"#{name}\""
        end

        def copy(record)
          record.slice(:id, :content, :embedding, :metadata).transform_values(&:dup)
        end

        def magnitude(vector) = Math.sqrt(vector.sum { |n| n * n })

        def euclidean(pairs) = 1.0 / (1 + Math.sqrt(pairs.sum { |a, b| (a - b)**2 }))

        def similarity(metric, left, right)
          pairs = left.zip(right)
          return euclidean(pairs) if metric == 'euclidean'

          dot = pairs.sum { |a, b| a * b }
          return dot if metric == 'inner_product'

          norm = magnitude(left) * magnitude(right)
          norm.zero? ? 0.5 : ((dot / norm) + 1) / 2
        end

        def matches?(metadata, filters)
          Array(filters).all? do |item|
            field = item[:field].to_s
            data = metadata&.transform_keys(&:to_s)
            data&.key?(field) && compare(item[:operator], data[field], item[:value])
          end
        end

        def compare(operator, value, target)
          case operator
          when 'eq' then value == target
          when 'ne' then value != target
          when 'in' then target.include?(value)
          else
            method = COMPARE.fetch(operator) { raise %(Unsupported filter operator: "#{operator}") }
            value.is_a?(Numeric) && value.public_send(method, target)
          end
        end
      end
    end
  end
end
