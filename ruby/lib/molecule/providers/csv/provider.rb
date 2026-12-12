# frozen_string_literal: true

require 'securerandom'
require_relative 'codec'
require_relative '../../bond'

module Molecule
  module Providers
    module Csv
      # Keep row rejection separate from parse and callback failures.
      class Batch
        DUPLICATE = /duplicate key|unique constraint|unique_violation|already exists/i

        def initialize(store, table, options)
          @store = store
          @table = table
          @options = options
          @mapping = options.fetch(:mapping, {}).transform_keys(&:to_s)
          @errors = []
          @imported = 0
          @processed = 0
        end

        def run(rows, job_id)
          total = rows.length
          rows.each_slice(@options.fetch(:batchSize)) do |batch|
            batch.each { |row| insert(row) }
            progress(total)
          end
          { jobId: job_id, totalRows: total, importedRows: @imported, skippedRows: total - @imported, errors: @errors }
        end

        private

        def progress(total)
          @options[:onProgress]&.call({ processed: @processed, total: total,
                                        percentage: (@processed.fdiv(total) * 100).round })
        end

        def insert(row)
          @processed += 1
          mapped = row.transform_keys { |key| @mapping.fetch(key.to_s, key) }
          return if @options[:validateRow] && !@options[:validateRow].call(mapped)

          persist(mapped)
        end

        def persist(row)
          @store.create(@table, row)
          @imported += 1
        rescue StandardError => e
          return if @options[:skipDuplicates] && DUPLICATE.match?(e.message)

          @errors << { row: @processed, message: e.message }
        end
      end

      # Bounded import and export through any registered datastore.
      class Provider
        @jobs = {}
        class << self
          attr_reader :jobs
        end
        LOCK = Mutex.new
        OPERATORS = { 'eq' => '=', 'neq' => '!=', 'gt' => '>', 'gte' => '>=', 'lt' => '<', 'lte' => '<=',
                      'in' => 'in', 'notIn' => 'not_in', 'like' => 'like' }.freeze

        def initialize(delimiter: ',', default_batch_size: 1000, max_export_rows: 50_000,
                       max_import_bytes: 50 * 1024 * 1024, max_import_rows: 250_000)
          @delimiter = delimiter
          @batch_size = default_batch_size
          @max_export = max_export_rows
          @max_bytes = max_import_bytes
          @max_rows = max_import_rows
        end

        def import_csv(table, data, options = nil)
          job(table, options) { Codec.parse_csv(read_input(data), @delimiter, @max_rows) }
        end

        def import_json(table, data, options = nil)
          job(table, options) { data.map { |value| json_row(value) } }
        end

        def export_json(table, query = nil)
          Bond.require(:datastore).find_many(table, find_options(query || {}))
        end

        def export_csv(table, query = nil)
          Codec.format_csv(export_json(table, query), query&.dig(:columns), @delimiter).b
        end

        def export_excel(table, query = nil)
          Codec.format_excel(export_json(table, query), query&.dig(:columns)).b
        end

        def get_job_status(id)
          LOCK.synchronize { self.class.jobs.fetch(id) { { jobId: id, status: 'pending' } } }
        end

        private

        def json_row(value)
          case value
          when Hash then value
          when Array then value.each_with_index.to_h { |item, i| [i.to_s, item] }
          else { 'value' => value }
          end
        end

        def job(table, options)
          id = SecureRandom.uuid
          save(id, 'processing')
          settings = { batchSize: @batch_size }.merge(options || {})
          rows = yield
          result = Batch.new(Bond.require(:datastore), table, settings).run(rows, id)
          save(id, 'completed', result: result)
          result
        rescue StandardError => e
          save(id, 'failed', error: e.message)
          raise
        end

        def save(id, status, **data)
          LOCK.synchronize { self.class.jobs[id] = data.merge(jobId: id, status: status) }
        end

        def read_input(data)
          bytes = data.is_a?(String) ? data : read_stream(data)
          if bytes.bytesize > @max_bytes
            raise ArgumentError, "This import is larger than #{@max_bytes} bytes, and was not read past that. " \
                                 'Pass a larger maxImportBytes to the provider to import it.'
          end

          bytes.dup.force_encoding('UTF-8').scrub
        end

        def read_stream(stream)
          bytes = +''.b
          while bytes.bytesize <= @max_bytes
            chunk = stream.read([16_384, @max_bytes + 1 - bytes.bytesize].min)
            break if !chunk || chunk.empty?

            bytes << chunk.b
          end
          stream.close if bytes.bytesize > @max_bytes && stream.respond_to?(:close)
          bytes
        end

        def find_options(query)
          options = { limit: [query[:limit] || @max_export, @max_export].min }
          filters = Array(query[:filters])
          options[:where] = filters.map { |filter| condition(filter) } unless filters.empty?
          projection(options, query)
        end

        def projection(options, query)
          options[:select] = query[:columns] unless Array(query[:columns]).empty?
          options[:orderBy] = query[:orderBy] unless Array(query[:orderBy]).empty?
          options
        end

        def condition(filter)
          filter.slice(:field, :value).merge(operator: OPERATORS.fetch(filter[:operator], '='))
        end
      end
    end
  end
end
