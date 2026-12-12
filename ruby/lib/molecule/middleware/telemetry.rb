# frozen_string_literal: true

require 'rack/body_proxy'
require_relative '../logger'

module Molecule
  class Middleware
    # Measure streaming responses through body close, including time spent writing.
    class Telemetry
      def initialize(app, exclude_paths: ['/health'], clock: nil)
        @app = app
        @exclude = exclude_paths
        @clock = clock || -> { Process.clock_gettime(Process::CLOCK_MONOTONIC, :millisecond) }
      end

      def call(env)
        path = env['PATH_INFO'] || env['REQUEST_URI'] || ''
        return @app.call(env) if @exclude.include?(path)

        started = @clock.call
        status, headers, body = @app.call(env)
        wrapped = Rack::BodyProxy.new(body) do
          record(env, method: env['REQUEST_METHOD'] || 'UNKNOWN', path:, status: status || 0,
                      duration_ms: @clock.call - started)
        end
        [status, headers, wrapped]
      end
    end

    # Log structured request metadata without logging query strings or bodies.
    class RequestLogging < Telemetry
      def initialize(app, base_fields: {}, resolve_fields: nil, **)
        super(app, **)
        @fields = base_fields
        @resolve = resolve_fields
      end

      def record(env, **properties)
        status = properties[:status]
        fields = { event: 'http.request', **properties, **@fields, **resolve(env, status) }
        Logger.public_send(severity(status), 'http.request', fields)
      end

      private

      def severity(status)
        return :error if status >= 500

        status >= 400 ? :warn : :info
      end

      def resolve(env, status)
        @resolve&.call(env, status) || {}
      rescue StandardError
        {}
      end
    end

    # Tracking failures do not interrupt a response.
    class Analytics < Telemetry
      def record(env, **properties)
        Bond.analytics.track(name: 'api.request', properties:)
      rescue StandardError => e
        Bond.logger.debug('api.request analytics track failed',
                          { error: e, method: env['REQUEST_METHOD'], path: properties[:path] })
      end
    end
  end
end
