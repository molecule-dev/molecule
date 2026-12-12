# frozen_string_literal: true

require 'time'
require_relative '../monitoring'

module Molecule
  module Providers
    # Run checks concurrently but publish a single ordered snapshot.
    class DefaultMonitoring
      RANK = %w[operational degraded down].freeze
      attr_reader :latest

      def initialize(check_timeout_ms: 10_000)
        @timeout = check_timeout_ms
        @checks = {}
        @lock = Mutex.new
      end

      def register(check)
        @lock.synchronize { @checks[check.name] = check }
      end

      def deregister(name) = @lock.synchronize { !@checks.delete(name).nil? }
      def registered_checks = @lock.synchronize { @checks.keys }

      def run_all
        timestamp = Time.now.utc.iso8601(3)
        checks = @lock.synchronize { @checks.values }
        workers = checks.map { |check| Thread.new { execute(check) } }
        results = workers.map(&:value)
        publish(timestamp, worst(results), results)
      end

      private

      def worst(results)
        results.map { |item| item[:status] }.max_by { |value| RANK.index(value) } || RANK.first
      end

      def publish(timestamp, status, results)
        checks = results.to_h { |entry| [entry[:name], entry] }
        report = { status:, checks:, timestamp: }
        previous = @lock.synchronize do
          earlier = @latest
          @latest = report
          earlier
        end
        results.each { |entry| log(entry, previous&.dig(:checks, entry[:name], :status)) }
        Bond.logger.debug("Health checks completed: #{status} (#{results.length} checks)")
        report
      end

      def execute(check)
        checked = Time.now.utc.iso8601(3)
        started = Monitoring.now
        result = measure(check)
        { name: check.name, category: check.category, checkedAt: checked, **result,
          latencyMs: result[:latencyMs] || (Monitoring.now - started) }
      end

      def measure(check)
        Timeout.timeout(@timeout.fdiv(1000)) { check.check }
      rescue Timeout::Error
        message = I18n.t('monitoring.check.timedOut', { timeoutMs: @timeout },
                         default: 'Check timed out after {{timeoutMs}}ms.')
        { status: 'down', message: }
      rescue StandardError => e
        { status: 'down', message: e.message }
      end

      def log(entry, previous)
        name = entry[:name]
        status = entry[:status]
        if status != 'operational'
          detail = "Health check '#{name}' is #{status}: #{entry[:message] || 'no details'}"
          Bond.logger.public_send(previous == status ? :debug : :warn, detail)
        elsif previous && previous != status
          Bond.logger.info("Health check '#{name}' recovered (was #{previous}, now operational)")
        end
      end
    end
  end
end
