# frozen_string_literal: true

require_relative '../http'
require_relative '../logger'
require_relative '../analytics'
require_relative '../i18n'

module Molecule
  module Providers
    # Invalidate the entire cache on writes and denials. A denial also prevents
    # stale or environment fallback until the next successful request.
    class Vault
      class Failure < StandardError; end
      class Denied < Failure; end

      URL = 'https://api.molecule.dev/v1/vault'
      MISSING = 'Molecule vault token not configured. Set MOLECULE_VAULT_TOKEN or pass token option.'

      # Keep network operations outside the cache lock. An outstanding read
      # cannot revive data from a generation invalidated by a concurrent write.
      class Cache
        def initialize(ttl)
          @ttl = ttl
          @mutex = Mutex.new
          @entries = {}
        end

        def snapshot(keys, now)
          @mutex.synchronize do
            hit = keys.all? { |key| @entries.key?(key) && now - @entries[key].first < @ttl }
            values = keys.to_h { |key| [key, @entries[key].last] } if hit
            [@entries, @denial, values]
          end
        end

        def complete(snapshot, values = nil, now = nil, clear: false)
          @mutex.synchronize do
            check(snapshot)
            @blocked = false
            @entries = {} if clear
            store(values, now) if values && snapshot.first.equal?(@entries)
          end
        end

        def deny(error)
          @mutex.synchronize do
            @entries = {}
            @blocked = true
            @denial = error
          end
        end

        def fallback(snapshot, keys, stale)
          @mutex.synchronize do
            check(snapshot)
            raise @denial if @blocked

            keys.to_h do |key|
              value = stale && @entries.key?(key) ? @entries[key].last : ENV.fetch(key, nil)
              [key, value]
            end
          end
        end

        private

        def check(snapshot)
          raise @denial unless snapshot[1].equal?(@denial)
        end

        def store(values, now)
          values.each do |key, value|
            @entries.delete(key)
            @entries[key] = [now, value&.freeze]
            @entries.shift if @entries.size > 1024
          end
        end
      end

      def initialize(**options)
        @url = options.fetch(:vaultUrl) { ENV.fetch('MOLECULE_VAULT_URL', URL) }
        @token = options.fetch(:token) { ENV.fetch('MOLECULE_VAULT_TOKEN', nil) }
        @app = options.fetch(:appId) { ENV.fetch('MOLECULE_APP_ID', nil) }
        @stale = options.fetch(:staleWhileError, true)
        @cache = Cache.new(options.fetch(:cacheTtl, 60_000))
      end

      def name = 'molecule'
      def get(key) = read([key], 'get')[key]
      def get_many(keys) = read(keys, 'getMany')
      def set(key, value) = update(key, 'PUT', { value: })
      def delete(key) = update(key, 'DELETE', nil)

      def available?
        snapshot = @cache.snapshot([], 0)
        request('isAvailable', 'GET', '')
        @cache.complete(snapshot)
        true
      rescue Failure
        false
      end

      def sync_to_env(keys)
        read(keys, 'syncToEnv').each { |key, value| ENV[key] = value unless value.nil? }
        nil
      rescue Failure
        Molecule::Logger.warn('Failed to sync secrets from Molecule vault.')
      end

      private

      def update(key, method, body)
        raise ArgumentError, 'Invalid vault secret key.' if key.to_s.empty? || %w[. ..].include?(key)

        snapshot = @cache.snapshot([], 0)
        request(method == 'PUT' ? 'set' : 'delete', method, "/#{Molecule::HTTP.encode(key)}", body)
        @cache.complete(snapshot, clear: true)
        nil
      end

      def read(keys, operation)
        now = Process.clock_gettime(Process::CLOCK_MONOTONIC, :millisecond)
        snapshot = @cache.snapshot(keys, now)
        return snapshot.last if snapshot.last

        data = request(operation, 'GET', "?#{URI.encode_www_form(keys: keys.join(','))}")
        values = decode(operation, data, keys)
        @cache.complete(snapshot, values, now)
        values
      rescue Failure
        fallback(snapshot, keys)
      end

      def fallback(snapshot, keys)
        @cache.fallback(snapshot, keys, @stale).tap do
          Molecule::Logger.warn('Molecule vault fetch failed, using fallback.')
        end
      end

      def decode(operation, data, keys)
        parsed = JSON.parse(data)
        fail_request(operation, 'Molecule vault returned an invalid secret map.') unless parsed.is_a?(Hash)
        keys.to_h do |key|
          if parsed.key?(key) && !parsed[key].is_a?(String)
            fail_request(operation, 'Molecule vault returned an invalid secret value.')
          end
          [key, parsed[key]]
        end
      rescue JSON::ParserError
        fail_request(operation, 'Molecule vault returned invalid JSON.')
      end

      def request(operation, method, path, body = nil)
        if @token.to_s.empty?
          fail_request(operation, Molecule::I18n.t('secrets.molecule.error.tokenNotConfigured', default: MISSING))
        end
        response = perform(method, path, body)
        response.fetch(:data)
      rescue Molecule::HTTP::Error => e
        http_error(operation, e.response&.fetch(:status))
      rescue StandardError => e
        raise if e.is_a?(Failure)

        fail_request(operation, 'Molecule vault network request failed.')
      end

      def perform(method, path, body)
        headers = { 'Authorization' => "Bearer #{@token}", 'Content-Type' => 'application/json' }
        headers['X-Molecule-App-Id'] = @app unless @app.to_s.empty?
        Molecule::HTTP.request("#{@url}/secrets#{path}", method:, body:, headers:, redirect: 'error',
                                                         responseType: 'text', timeout: 10_000)
      end

      def http_error(operation, status)
        fail_request(operation, 'Molecule vault network request failed.') unless status
        message = Molecule::I18n.t('secrets.molecule.error.vaultError', { status: status.to_s, error: '' },
                                   default: 'Molecule vault error: {{status}}')
        fail_request(operation, message, denied: [401, 403].include?(status))
      end

      def fail_request(operation, message, denied: false)
        error = (denied ? Denied : Failure).new(message)
        @cache.deny(error) if denied
        Molecule::Analytics.track_bond_failure(bond: 'secrets-molecule', operation:, error:)
        raise error, cause: nil
      end
    end
  end
end
