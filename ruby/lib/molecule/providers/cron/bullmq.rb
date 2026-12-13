# frozen_string_literal: true

require 'json'
require 'time'
require 'uri'
require_relative '../../bond'
require_relative 'expression'

module Molecule
  module Providers
    module Cron
      # Connection URL parsing and TLS normalization for BullMQ cron.
      module BullmqConnection
        DEFAULT_QUEUE_NAME = 'molecule-cron'

        module_function

        def pause_key(queue_name, job_id) = "#{queue_name}:cron-paused:#{job_id}"

        def parse_connection(conn)
          base = { host: conn[:host] || 'localhost', port: conn[:port] || 6379,
                   password: conn[:password], db: conn[:db] }
          url = conn[:url] ? redis_endpoint(conn[:url]) : nil
          apply_url(base, url) if url
          apply_tls(base, conn[:tls], url)
          base.compact
        end

        def redis_endpoint(value)
          uri = URI.parse(value)
          return uri if %w[redis rediss].include?(uri.scheme)

          raise 'BullMQ cron requires a redis or rediss connection URL.'
        rescue URI::InvalidURIError
          raise 'BullMQ cron requires a redis or rediss connection URL.'
        end

        def apply_url(base, uri)
          host = uri.host.to_s
          base[:host] = host.sub(/\A\[|\]\z/, '') unless host.empty?
          base[:port] = uri.port if uri.port
          apply_url_db(base, uri)
          apply_url_auth(base, uri)
        end

        def apply_url_db(base, uri)
          path = uri.path.to_s
          base[:db] = path[1..].to_i if path.length > 1
        end

        def apply_url_auth(base, uri)
          base[:username] = URI.decode_www_form_component(uri.user) unless uri.user.to_s.empty?
          base[:password] = URI.decode_www_form_component(uri.password) unless uri.password.to_s.empty?
        end

        def apply_tls(base, tls, uri)
          if tls == true || (tls.nil? && uri&.scheme == 'rediss')
            base[:tls] = {}
          elsif tls.is_a?(Hash)
            base[:tls] = tls
          end
        end
      end

      # Minimal Redis-backed job-scheduler queue matching BullMQ key conventions.
      class RedisSchedulerQueue
        attr_reader :client

        def initialize(queue_name, connection)
          require 'redis'
          @queue_name = queue_name
          @client = Redis.new(**redis_args(connection))
          @schedulers_key = "bull:#{queue_name}:repeat"
        end

        def upsert_job_scheduler(id, repeat_opts, template)
          next_at = Expression.next_run(repeat_opts[:pattern], timezone: repeat_opts[:tz])
          payload = repeat_opts.merge(id:, name: template[:name], next: next_at ? (next_at.to_f * 1000).to_i : nil)
          @client.hset(@schedulers_key, id, JSON.generate(payload))
        end

        def remove_job_scheduler?(id)
          @client.hdel(@schedulers_key, id).positive?
        end
        alias remove_job_scheduler remove_job_scheduler?

        def get_job_scheduler(id)
          raw = @client.hget(@schedulers_key, id)
          raw ? JSON.parse(raw, symbolize_names: true) : nil
        end

        def close = @client.close

        private

        def redis_args(conn)
          args = conn.slice(:host, :port, :username, :password, :db)
          args[:ssl] = true if conn[:tls]
          args[:ssl_params] = conn[:tls] if conn[:tls].is_a?(Hash) && !conn[:tls].empty?
          args
        end
      end

      # Worker tick processing and repeat-option construction for BullMQ cron.
      module BullmqWorker
        def process_job(job_name)
          record = @handlers[job_name]
          return warn_missing_handler(job_name) unless record
          return if paused_in_redis?(job_name, record)
          return warn_overlap(job_name) if record[:no_overlap] && record[:running].positive?

          run_worker_handler(job_name, record)
        end

        private

        def warn_missing_handler(job_name)
          Molecule::Bond.logger.warn(
            "BullMQ cron job '#{job_name}' ticked but has no registered handler in this process — " \
            "call schedule('#{job_name}', ...) again on every boot to re-attach it after a restart."
          )
        end

        def paused_in_redis?(job_name, record)
          paused = @queue.client.get(BullmqConnection.pause_key(@queue_name, job_name))
          record[:status] = paused ? 'paused' : 'active'
          !paused.nil?
        end

        def warn_overlap(job_name)
          Molecule::Bond.logger.warn(
            "BullMQ cron job '#{job_name}' skipped: previous execution still running on this worker (noOverlap)"
          )
        end

        def run_worker_handler(job_name, record)
          record[:running] += 1
          record[:run_count] += 1
          record[:last_run] = Time.now.utc
          record[:handler].call
        rescue StandardError => e
          Molecule::Bond.logger.error("Cron job handler threw for '#{job_name}' — job marked failed",
                                      { errorType: e.class.name, jobId: job_name })
          raise 'The scheduled cron handler failed.'
        ensure
          record[:running] -= 1
        end

        def build_repeat_opts(cron, options)
          opts = { pattern: cron }
          tz = (options[:timezone] || @default_timezone).to_s
          opts[:tz] = tz unless tz.empty?
          opts[:limit] = options[:maxRuns] unless options[:maxRuns].nil?
          apply_repeat_dates(opts, options)
        end

        def apply_repeat_dates(opts, options)
          opts[:startDate] = to_time(options[:startDate]) if options[:startDate]
          opts[:endDate] = to_time(options[:endDate]) if options[:endDate]
          opts
        end

        def to_time(value) = value.is_a?(Time) ? value.utc : Time.iso8601(value.to_s).utc

        def invoke_immediate(name, record, phase)
          record[:run_count] += 1
          record[:last_run] = Time.now.utc
          record[:running] += 1
          record[:handler].call
        rescue StandardError => e
          Molecule::Bond.logger.error("Cron job handler threw for '#{name}' during #{phase}",
                                      { errorType: e.class.name, jobId: name })
          raise
        ensure
          record[:running] -= 1
        end
      end

      # BullMQ-backed distributed CronProvider implementation.
      class Bullmq
        include BullmqWorker

        attr_reader :connection_options, :queue_name

        def initialize(config)
          @queue_name = config[:queueName] || BullmqConnection::DEFAULT_QUEUE_NAME
          @default_timezone = config[:timezone]
          @connection_options = BullmqConnection.parse_connection(config.fetch(:connection))
          @queue = config[:queue] || RedisSchedulerQueue.new(@queue_name, @connection_options)
          @worker = config[:worker]
          @on_error = config[:onError]
          @handlers = {}
        end

        def schedule(name, cron, handler, options = nil)
          opts = options || {}
          record = { name:, cron:, handler:, status: 'active', last_run: nil, run_count: 0,
                     no_overlap: opts[:noOverlap] == true, running: 0 }
          @queue.upsert_job_scheduler(name, build_repeat_opts(cron, opts), { name:, data: {} })
          @handlers[name] = record
          invoke_immediate(name, record, 'runOnInit') if opts[:runOnInit]
          name
        end

        def cancel(job_id)
          record = @handlers[job_id]
          removed = @queue.remove_job_scheduler(job_id)
          raise "Cron job not found: #{job_id}" if !record && !removed

          @queue.client.del(BullmqConnection.pause_key(@queue_name, job_id))
          @handlers.delete(job_id)
          nil
        end

        def list
          @handlers.map do |id, record|
            paused = @queue.client.get(BullmqConnection.pause_key(@queue_name, id))
            scheduler = @queue.get_job_scheduler(id)
            record[:status] = paused ? 'paused' : 'active'
            format_job(id, record, paused, scheduler)
          end
        end

        def pause(job_id)
          record = fetch_handler!(job_id)
          @queue.client.set(BullmqConnection.pause_key(@queue_name, job_id), '1')
          record[:status] = 'paused'
          nil
        end

        def resume(job_id)
          record = fetch_handler!(job_id)
          @queue.client.del(BullmqConnection.pause_key(@queue_name, job_id))
          record[:status] = 'active'
          nil
        end

        def run_now(job_id)
          record = fetch_handler!(job_id)
          invoke_immediate(job_id, record, 'runNow')
          nil
        end

        def close
          @worker&.close
        ensure
          @queue.close
        end

        private

        def fetch_handler!(job_id)
          @handlers[job_id] || raise("Cron job not found: #{job_id}")
        end

        def format_job(id, record, paused, scheduler)
          job = { id:, name: record[:name], cron: record[:cron], status: record[:status], runCount: record[:run_count] }
          job[:lastRun] = record[:last_run] if record[:last_run]
          next_ms = scheduler&.dig(:next)
          job[:nextRun] = Time.at(next_ms / 1000.0).utc if !paused && !next_ms.nil?
          job
        end
      end
    end
  end
end
