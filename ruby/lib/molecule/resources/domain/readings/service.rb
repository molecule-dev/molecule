# frozen_string_literal: true

require 'time'
require_relative '../router'
require_relative 'validation'

module Molecule
  module Resources
    module Domain
      module Readings
        GRANULARITY_TRUNC = {
          '5min' => "date_trunc('minute', recorded_at) - " \
                    "(extract(minute FROM recorded_at)::int % 5) * interval '1 minute'",
          'hour' => "date_trunc('hour', recorded_at)",
          'day' => "date_trunc('day', recorded_at)"
        }.freeze

        # Time-series ingestion, raw query, and bucket aggregation service.
        module Service
          module_function

          def ingest_reading(owner_id, raw_data)
            d = Support.normalize_hash(raw_data)
            Database.create(TABLE, {
                              owner_id:, sensor_id: d['sensor_id'], metric: d['metric'], value: d['value'],
                              unit: d['unit'], recorded_at: d['recorded_at'] || Support.iso_now,
                              metadata: d['metadata']
                            })[:data]
          end

          def ingest_bulk(owner_id, readings)
            readings.each { |r| ingest_reading(owner_id, r) }
            readings.length
          end

          def list_raw_readings(owner_id, opts = {})
            o = Support.normalize_hash(opts)
            where = build_where(owner_id, o)
            rows = Database.find_many(TABLE, where:, orderBy: [{ field: 'recorded_at', direction: 'asc' }],
                                             limit: o['limit'] || 1000)
            rows.map { |r| format_raw_point(r) }
          end

          def list_aggregated_readings(owner_id, raw_opts)
            o = Support.normalize_hash(raw_opts)
            return SqliteAggregation.aggregate(owner_id, o) if sqlite_pool?

            sql, params = build_agg_sql(owner_id, o)
            Database.query(sql, params)[:rows].map { |r| format_agg_point(r) }
          end

          def count_readings(owner_id)
            Database.count(TABLE, [{ field: 'owner_id', operator: '=', value: owner_id }])
          end

          def build_where(owner_id, opts)
            where = [{ field: 'owner_id', operator: '=', value: owner_id }]
            where << { field: 'sensor_id', operator: '=', value: opts['sensor_id'] } if opts['sensor_id']
            where << { field: 'metric', operator: '=', value: opts['metric'] } if opts['metric']
            where << { field: 'recorded_at', operator: '>=', value: opts['from'] } if opts['from']
            where << { field: 'recorded_at', operator: '<=', value: opts['to'] } if opts['to']
            where
          end

          def format_raw_point(row)
            rec = row['recorded_at']
            {
              'recorded_at' => rec.respond_to?(:iso8601) ? rec.utc.iso8601(3) : rec.to_s,
              'value' => Support.js_num(row['value']), 'metric' => row['metric'],
              'sensor_id' => row['sensor_id'], 'unit' => row['unit']
            }
          end

          def format_agg_point(row)
            bucket = row['bucket_at']
            stats = %w[min max avg sum].to_h { |key| [key, Support.js_num(row[key])] }
            row.slice('metric', 'sensor_id')
               .merge(stats, 'bucket_at' => iso_time(bucket), 'count' => row['count'].to_i)
          end

          def iso_time(value) = value.respond_to?(:iso8601) ? value.utc.iso8601(3) : value.to_s

          def sqlite_pool?
            Database.pool? && Database.pool.respond_to?(:dialect) && Database.pool.dialect == :sqlite
          end

          def build_agg_sql(owner_id, opts)
            trunc = GRANULARITY_TRUNC.fetch(opts['granularity'])
            params = [owner_id]
            clauses = ['owner_id = $1']
            append_agg_filters(clauses, params, opts)
            limit = Integer(opts.fetch('limit', 5000))
            sql = agg_select_sql(trunc, clauses.join(' AND '), limit)
            [sql, params]
          end

          def append_agg_filters(clauses, params, opts)
            [['sensor_id', '='], ['metric', '='], ['from', '>='], ['to', '<=']].each do |key, op|
              next unless opts[key]

              col = %w[from to].include?(key) ? 'recorded_at' : key
              params << opts[key]
              clauses << "#{col} #{op} $#{params.length}"
            end
          end

          def agg_select_sql(trunc, where_clause, limit)
            "SELECT #{trunc} AS bucket_at, metric, sensor_id, MIN(value) AS min, MAX(value) AS max, " \
              "AVG(value) AS avg, SUM(value) AS sum, COUNT(*) AS count FROM #{TABLE} " \
              "WHERE #{where_clause} GROUP BY bucket_at, metric, sensor_id ORDER BY bucket_at ASC LIMIT #{limit}"
          end
        end

        # Generate the same UTC aggregation buckets on SQLite.
        module SqliteAggregation
          BUCKET_SECONDS = { '5min' => 300, 'hour' => 3600, 'day' => 86_400 }.freeze

          module_function

          def aggregate(owner_id, opts)
            rows = Database.find_many(TABLE, where: Service.build_where(owner_id, opts),
                                             orderBy: [{ field: 'recorded_at', direction: 'asc' }], limit: 10_000)
            groups = group_by_bucket(rows, opts['granularity'])
            ordered = groups.sort_by { |(bucket, _, _), _| bucket }
            ordered.first(opts['limit'] || 5000).map do |(bucket, metric, sensor), vals|
              summarize_bucket(bucket, metric, sensor, vals)
            end
          end

          def group_by_bucket(rows, granularity)
            rows.each_with_object(Hash.new { |h, k| h[k] = [] }) do |row, map|
              key = [truncate_bucket(row['recorded_at'], granularity), row['metric'], row['sensor_id']]
              map[key] << row['value'].to_f
            end
          end

          def truncate_bucket(raw, granularity)
            time = Time.parse(raw.to_s).to_i
            step = BUCKET_SECONDS.fetch(granularity, 86_400)
            Time.at(time - (time % step)).utc.iso8601(3)
          end

          def summarize_bucket(bucket, metric, sensor, vals)
            total = vals.sum
            {
              'bucket_at' => bucket, 'metric' => metric, 'sensor_id' => sensor,
              'min' => Support.js_num(vals.min), 'max' => Support.js_num(vals.max),
              'avg' => Support.js_num(total / vals.length), 'sum' => Support.js_num(total),
              'count' => vals.length
            }
          end
        end

        # Express-style HTTP routes for the readings resource.
        module Mount
          module_function

          def mount_readings_routes(router, prefix: '')
            base = prefix.empty? ? '/' : prefix
            router.post(base, Validator.validate_body { |b| Validation.parse_create(b) }, method(:handle_create))
            router.post("#{prefix}/bulk", Validator.validate_body do |b|
              Validation.parse_bulk(b)
            end, method(:handle_bulk))
            router.get(base, Validator.validate_query { |q| Validation.parse_query(q) }, method(:handle_list))
          end

          def handle_create(req, res)
            uid = Support.require_user(res)
            res.status(201).json(Service.ingest_reading(uid, req.body)) if uid
          end

          def handle_bulk(req, res)
            uid = Support.require_user(res)
            return unless uid

            inserted = Service.ingest_bulk(uid, req.body['readings'])
            res.status(201).json({ 'inserted' => inserted })
          end

          def handle_list(req, res)
            uid = Support.require_user(res)
            return unless uid

            granularity = req.query['granularity'] || 'raw'
            opts = query_opts(req.query)
            return res.json(Service.list_raw_readings(uid, opts)) if granularity == 'raw'

            res.json(Service.list_aggregated_readings(uid, opts.merge('granularity' => granularity)))
          end

          def query_opts(query)
            {
              'sensor_id' => query['sensor_id'].is_a?(String) ? query['sensor_id'] : nil,
              'metric' => query['metric'].is_a?(String) ? query['metric'] : nil,
              'from' => query['from'].is_a?(String) ? query['from'] : nil,
              'to' => query['to'].is_a?(String) ? query['to'] : nil,
              'limit' => query['limit'].is_a?(Numeric) ? query['limit'] : nil
            }.compact
          end
        end
      end
    end
  end
end
