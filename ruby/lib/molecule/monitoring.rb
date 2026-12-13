# frozen_string_literal: true

require 'net/http'
require 'timeout'
require_relative 'core'
require_relative 'i18n'

module Molecule
  # Each check resolves its service when it runs, so replacements are visible immediately.
  module Monitoring
    extend Core

    bond_type 'monitoring', error: 'Monitoring provider not configured. Call setProvider() first.'
    optional_provider

    Check = Data.define(:name, :category, :operation) do
      def check = operation.call
    end

    def self.run_all = provider.run_all
    def self.latest = provider.latest
    def self.now = Process.clock_gettime(Process::CLOCK_MONOTONIC, :millisecond)

    def self.custom_check(name, category: 'custom', &operation)
      Check.new(name, category, operation)
    end

    def self.bond_check(type, name: "bond:#{type}", category: 'bonds')
      custom_check(name, category:) do
        next { status: 'operational' } if Bond.bonded?(type)

        message = I18n.t('monitoring.check.bond.notBonded', { bondType: type },
                         default: "Bond '{{bondType}}' is not registered.")
        { status: 'down', message: }
      end
    end

    def self.database_check(name: 'database', category: 'infrastructure')
      custom_check(name, category:) { probe(:database) { |pool| pool.query('SELECT 1') } }
    end

    def self.cache_check(name: 'cache', category: 'infrastructure')
      custom_check(name, category:) do
        probe(:cache) do |cache|
          key = '__molecule_health_check__'
          cache.set(key, 1, ttl: 5)
          cache.get(key)
          cache.delete(key)
        end
      end
    end

    def self.probe(type)
      service = Bond.get(type)
      unless service
        message = I18n.t("monitoring.check.#{type}.notBonded", default: "#{type.capitalize} bond not configured.")
        return { status: 'down', message: }
      end
      start = now
      yield service
      { status: 'operational', latencyMs: now - start }
    rescue StandardError => e
      { status: 'down', latencyMs: now - start, message: e.message }
    end

    def self.http_check(url, name: nil, category: 'external', **)
      uri = URI.parse(url)
      Check.new(name || uri.hostname, category, HttpProbe.new(uri, **))
    end

    # Limit the total request time in addition to the per-operation socket deadlines.
    class HttpProbe
      def initialize(uri, timeout_ms: 5000, clock: Monitoring.method(:now), request: nil, **criteria)
        @uri = uri
        @timeout = timeout_ms.fdiv(1000)
        @expected = criteria[:expected_status]
        @threshold = criteria[:degraded_threshold_ms]
        @clock = clock
        @request = request || method(:request_status)
      end

      def call
        start = @clock.call
        status = Timeout.timeout(@timeout) { @request.call(@uri) }
        evaluate(status, @clock.call - start)
      rescue Timeout::Error
        { status: 'down', latencyMs: @clock.call - start,
          message: I18n.t('monitoring.check.http.timeout', default: 'Request timed out.') }
      rescue StandardError => e
        { status: 'down', latencyMs: @clock.call - start, message: "fetch failed: #{e.message}" }
      end

      private

      def request_status(uri)
        Net::HTTP.start(uri.hostname, uri.port, use_ssl: uri.scheme == 'https',
                                                open_timeout: @timeout, read_timeout: @timeout) do |client|
          client.request(Net::HTTP::Get.new(uri)) { |response| return response.code.to_i }
        end
      end

      def evaluate(status, latency)
        accepted = @expected ? status == @expected : status.between?(200, 299)
        unless accepted
          message = I18n.t('monitoring.check.http.badStatus', { status: }, default: 'HTTP {{status}} response.')
          return { status: 'down', latencyMs: latency, message: }
        end
        return { status: 'operational', latencyMs: latency } unless @threshold && latency > @threshold

        message = I18n.t('monitoring.check.http.degraded', { latencyMs: latency, thresholdMs: @threshold },
                         default: 'Response time {{latencyMs}}ms exceeded threshold {{thresholdMs}}ms.')
        { status: 'degraded', latencyMs: latency, message: }
      end
    end
  end
end
