# frozen_string_literal: true

require 'json'
require 'securerandom'
require 'time'
require_relative '../../database'
require_relative 'export'
require_relative 'query_builder'
require_relative 'scheduling'

module Molecule
  module Providers
    module Reporting
      # Helper methods for mapping schedules rows and running due report deliveries.
      module ScheduleStore
        private

        def schedules_table = "#{QueryBuilder.sanitize_identifier(@table_prefix)}schedules"

        def ensure_schedules_table
          table = schedules_table
          Molecule::Database.query(create_schedules_ddl(table))
          Molecule::Database.query(%(ALTER TABLE "#{table}" ADD COLUMN IF NOT EXISTS "last_run_at" TIMESTAMPTZ))
        end

        def create_schedules_ddl(table)
          "CREATE TABLE IF NOT EXISTS \"#{table}\" (\"id\" TEXT PRIMARY KEY, \"name\" TEXT NOT NULL, " \
            '"query" JSONB NOT NULL, "format" TEXT NOT NULL, "schedule" TEXT NOT NULL, ' \
            '"recipients" JSONB, "created_at" TIMESTAMPTZ DEFAULT NOW(), "last_run_at" TIMESTAMPTZ)'
        end

        def load_schedules
          ensure_schedules_table
          cols = '"id", "name", "query", "format", "schedule", "recipients", "created_at", "last_run_at"'
          sql = %(SELECT #{cols} FROM "#{schedules_table}" ORDER BY "created_at" ASC)
          Molecule::Database.query(sql)[:rows].map { |row| to_stored_schedule(row) }
        end

        def to_stored_schedule(row)
          { id: row['id'].to_s, name: row['name'].to_s,
            query: parse_json_col(row['query'], { table: '', measures: [] }),
            format: row['format'], schedule: row['schedule'].to_s,
            **schedule_meta(row) }
        end

        def schedule_meta(row)
          { recipients: parse_json_col(row['recipients'], []),
            createdAt: to_iso_or_nil(row['created_at']),
            lastRunAt: to_iso_or_nil(row['last_run_at']) }
        end

        def parse_json_col(value, fallback)
          return fallback if value.nil?
          return value unless value.is_a?(String)

          JSON.parse(value)
        rescue JSON::ParserError
          fallback
        end

        def to_iso_or_nil(value)
          return nil if value.nil?

          value.is_a?(Time) ? value.getutc.iso8601(3) : value.to_s
        end

        def run_single_schedule(entry, deliver, now, result)
          data = export(entry[:query], entry[:format])
          deliver.call({ schedule: entry, data:, recipients: entry[:recipients], format: entry[:format] })
          mark_schedule_run(entry[:id], now)
          result[:delivered] << entry[:id]
        rescue StandardError => e
          result[:failed] << { id: entry[:id], error: e.message }
        end

        def mark_schedule_run(id, now)
          Molecule::Database.query(%(UPDATE "#{schedules_table}" SET "last_run_at" = $1 WHERE "id" = $2),
                                   [now.getutc.iso8601(3), id])
        end
      end

      # Database-backed reporting provider using Molecule::Database SQL pool.
      class Database
        include ScheduleStore

        DEFAULT_PREFIX = '_reporting_'
        DEFAULT_MAX_ROWS = 10_000

        def initialize(table_prefix: nil, max_rows: nil, **compat)
          @table_prefix = table_prefix || compat[:tablePrefix] || DEFAULT_PREFIX
          @max_rows = max_rows || compat[:maxRows] || DEFAULT_MAX_ROWS
        end

        def aggregate(query_spec)
          data_q = QueryBuilder.build_aggregate_sql(query_spec, @max_rows)
          count_q = QueryBuilder.build_aggregate_count_sql(query_spec)
          data_res = Molecule::Database.query(data_q[:sql], data_q[:params])
          count_res = Molecule::Database.query(count_q[:sql], count_q[:params])
          { rows: data_res[:rows], total: (count_res[:rows].first&.fetch('total', '0') || '0').to_i }
        end

        def time_series(query_spec)
          built = QueryBuilder.build_time_series_sql(query_spec)
          rows = Molecule::Database.query(built[:sql], built[:params])[:rows]
          points = rows.map { |row| map_time_series_point(row) }
          { points:, interval: fetch(query_spec, :interval) }
        end

        def export(query_spec, format)
          if time_series_query?(query_spec)
            rows = time_series(query_spec)[:points].map { |point| { 'date' => point[:date] }.merge(point[:values]) }
            return Export.format(rows, format)
          end

          built = QueryBuilder.build_aggregate_sql(query_spec, @max_rows)
          Export.format(Molecule::Database.query(built[:sql], built[:params])[:rows], format)
        end

        def schedule(report)
          ensure_schedules_table
          id = SecureRandom.uuid
          recipients = fetch(report, :recipients)
          sql = %(INSERT INTO "#{schedules_table}" ("id", "name", "query", "format", "schedule", "recipients") ) \
                'VALUES ($1, $2, $3, $4, $5, $6)'
          Molecule::Database.query(sql, [id, fetch(report, :name), JSON.generate(fetch(report, :query)),
                                         fetch(report, :format), fetch(report, :schedule),
                                         recipients ? JSON.generate(recipients) : nil])
          id
        end

        def cancel_schedule(schedule_id)
          ensure_schedules_table
          Molecule::Database.query(%(DELETE FROM "#{schedules_table}" WHERE "id" = $1), [schedule_id])
          nil
        end

        def list_schedules = load_schedules

        def run_due_reports(deliver = nil, options = nil, &block)
          opts = options || {}
          now = fetch(opts, :now) || Time.now.utc
          due_check = resolve_due_check(opts)
          result = { delivered: [], skipped: [], failed: [] }
          load_schedules.each { |entry| process_schedule(entry, deliver || block, due_check, now, result) }
          result
        end

        def resolve_due_check(opts)
          fetch(opts, :isDue) || fetch(opts, :is_due) || Scheduling.method(:schedule_due?)
        end

        private

        def process_schedule(entry, callback, due_check, now, result)
          return result[:skipped] << entry[:id] unless due_check.call(entry, now)

          run_single_schedule(entry, callback, now, result)
        end

        def time_series_query?(query_spec)
          query_spec.key?(:dateField) || query_spec.key?('dateField') ||
            query_spec.key?(:date_field) || query_spec.key?('date_field')
        end

        def map_time_series_point(row)
          raw_date = row['date']
          date_str = raw_date.is_a?(Time) ? raw_date.getutc.iso8601(3) : raw_date.to_s
          values = row.each_with_object({}) do |(key, val), out|
            next if key == 'date'

            out[key] = to_number(val)
          end
          { date: date_str, values: }
        end

        def to_number(val)
          return val if val.is_a?(Numeric)

          num = Float(val)
          (num % 1).zero? ? num.to_i : num
        end

        def fetch(hash, key) = hash.key?(key) ? hash[key] : hash[key.to_s]
      end
    end
  end
end
