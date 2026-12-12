# frozen_string_literal: true

require 'time'
require_relative '../../http'

module Molecule
  module Providers
    module Markets
      # FX snapshots are shared with other runtimes through the optional cache bond.
      class Fx
        def initialize(base_url: self.class::URL, timeout: 10_000, cache_ttl_ms: 3_600_000, **options)
          @url = base_url
          @timeout = timeout
          @ttl = cache_ttl_ms
          @options = options
          @cache = {}
          @mutex = Mutex.new
        end

        def get_rate(from, to, options = nil)
          rates = get_daily_rates(options).fetch(:rates)
          return 1 if from == to

          source = rates.fetch(from) { raise "#{self.class::LABEL} snapshot does not include source currency: #{from}" }
          target = rates.fetch(to) { raise "#{self.class::LABEL} snapshot does not include target currency: #{to}" }
          target.fdiv(source)
        end

        def convert(amount_minor, from, to, options = nil)
          amount = amount_minor * get_rate(from, to, options)
          amount - amount.floor >= 0.5 ? amount.ceil : amount.floor
        end

        def get_daily_rates(options = nil)
          date = options && (options[:as_of] || options[:asOf])
          snapshot = date ? historical(key(date)) : latest
          { asOf: snapshot.fetch(:asOf), pivot: snapshot.fetch(:base, 'EUR'), rates: snapshot.fetch(:rates) }
        end

        private

        def key(date)
          date = date.getutc if date.is_a?(Time)
          date.to_s[0, 10]
        end

        def local(key)
          @mutex.synchronize do
            value, expiry = @cache[key]
            return value if expiry && expiry > Process.clock_gettime(Process::CLOCK_MONOTONIC)

            @cache.delete(key)
            nil
          end
        end

        def remember(key, value)
          if @ttl.positive?
            expiry = Process.clock_gettime(Process::CLOCK_MONOTONIC) + (@ttl / 1000.0)
            @mutex.synchronize { @cache[key] = [value, expiry] }
          end
          value
        end

        def cache_key(key) = "molecule:fx-rates:#{self.class::LABEL.downcase}:#{key}"

        def cached(key)
          local(key) || remote(key)
        end

        def remote(key)
          data = Bond.get(:cache)&.get(cache_key(key))&.transform_keys(&:to_sym)
          return unless data

          data[:rates] = data.fetch(:rates).transform_keys(&:to_s)
          remember(key, data)
        rescue StandardError
          nil
        end

        def store(key, snapshot)
          remember(key, snapshot)
          Bond.get(:cache)&.set(cache_key(key), snapshot, ttl: [1, @ttl / 1000].max)
          snapshot
        rescue StandardError
          snapshot
        end

        def latest
          cached('latest') || begin
            snapshot = fetch_latest
            store('latest', snapshot)
            store(key(snapshot[:asOf]), snapshot)
          end
        end

        def fetch_text(url, accept)
          Molecule::HTTP.get(url, headers: { 'Accept' => accept }, timeout: @timeout, responseType: 'text').fetch(:data)
        end
      end
    end
  end
end
