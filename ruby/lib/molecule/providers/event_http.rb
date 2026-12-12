# frozen_string_literal: true

require 'net/http'
require 'json'
require 'time'
require 'openssl'
require_relative '../logger'

module Molecule
  module Providers
    # Send the exact bytes that were signed. Redirects never forward credentials.
    module EventHTTP
      private

      def post(url, body, headers = {}, timeout: 10)
        uri = URI(url)
        raise ArgumentError, 'Expected an HTTP endpoint' unless uri.is_a?(URI::HTTP)

        client = Net::HTTP.new(uri.hostname, uri.port, nil)
        client.use_ssl = uri.is_a?(URI::HTTPS)
        client.open_timeout = client.read_timeout = client.write_timeout = timeout
        client.post(uri.request_uri, body, { 'Content-Type' => 'application/json' }.merge(headers))
      end
    end

    # Best-effort analytics HTTP sink.
    class HttpAnalytics
      include EventHTTP

      def initialize(url: ENV.fetch('MOLECULE_ANALYTICS_URL', nil), source: 'unknown', timeout_ms: 5000, on_error: nil)
        @url = url
        @source = source
        @timeout = timeout_ms / 1000.0
        @on_error = on_error
      end

      def identify(user) = emit('identify', user)
      def track(**event) = emit('track', event)
      def page(view) = emit('page', view)
      def group(id, traits = nil) = emit('group', { groupId: id, traits: }.compact)

      private

      def emit(kind, event)
        return if @url.to_s.empty?

        payload = { kind:, source: @source, sentAt: Time.now.utc.iso8601(3), event: }
        response = post(@url, JSON.generate(payload), timeout: @timeout)
        unless response.is_a?(Net::HTTPSuccess)
          @on_error&.call(RuntimeError.new("analytics endpoint responded #{response.code}"))
        end
        nil
      rescue StandardError => e
        @on_error&.call(e)
        nil
      end
    end

    # Resolve app configuration per event so rotated tokens take effect immediately.
    class HttpActivity
      include EventHTTP

      def initialize(url: nil, token: nil, app_id: nil)
        @url = url
        @token = token
        @app_id = app_id
      end

      def record(event)
        url = @url || ENV.fetch('MOLECULE_ACTIVITY_URL', nil)
        if url.to_s.empty?
          return Logger.debug('[activity] no activity URL configured (MOLECULE_ACTIVITY_URL); skipping POST')
        end

        publish(url, event)
        nil
      rescue StandardError => e
        Logger.warn('[activity] failed to POST activity event:', e)
        nil
      end

      private

      def publish(url, event)
        response = post(url, JSON.generate(event), headers)
        return if response.is_a?(Net::HTTPSuccess)

        Logger.warn("[activity] POST #{url} failed: #{response.code} #{response.message}")
      end

      def headers
        token = @token || ENV.fetch('MOLECULE_VAULT_TOKEN', nil)
        app_id = @app_id || ENV.fetch('MOLECULE_APP_ID', nil)
        result = {}
        result['Authorization'] = "Bearer #{token}" unless token.to_s.empty?
        result['X-Molecule-App-Id'] = app_id unless app_id.to_s.empty?
        result
      end
    end
  end
end
