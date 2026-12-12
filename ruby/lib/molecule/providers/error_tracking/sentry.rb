# frozen_string_literal: true

require 'securerandom'
require 'time'
require_relative '../../http'
require_relative 'sentry_dsn'

module Molecule
  module Providers
    module ErrorTracking
      # Thread-isolated Sentry scope storing user, tags, extra context and breadcrumbs.
      class SentryScope
        attr_accessor :user
        attr_reader :tags, :extra, :breadcrumbs

        def initialize(user: nil, tags: {}, extra: {}, breadcrumbs: [])
          @user = user
          @tags = tags.dup
          @extra = extra.dup
          @breadcrumbs = breadcrumbs.dup
        end

        def clone_scope
          SentryScope.new(user: @user&.dup, tags: @tags, extra: @extra, breadcrumbs: @breadcrumbs)
        end

        def add_breadcrumb(crumb)
          entry = crumb.is_a?(Hash) ? crumb.dup : { message: crumb.to_s }
          entry[:timestamp] ||= Time.now.utc.to_f
          @breadcrumbs << entry
          @breadcrumbs.shift while @breadcrumbs.length > 100
        end
      end

      # Sentry error tracking provider with lazy DSN init, scopes, breadcrumbs and envelopes.
      class Sentry
        attr_reader :environment, :traces_sample_rate

        def initialize
          @initialized = false
          @parsed_dsn = nil
          @environment = nil
          @traces_sample_rate = nil
          @last_flush_ok = true
          @scope_key = :"molecule_sentry_scope_#{object_id}"
        end

        def capture_exception(error, context = nil)
          return nil unless ensure_initialized?

          event = build_event('error', context, exception: SentryDsn.exception_payload(error))
          send_envelope(event)
          event[:event_id]
        end

        def capture_message(message, level = 'info', context = nil)
          return nil unless ensure_initialized?

          event = build_event(level || 'info', context, message:)
          send_envelope(event)
          event[:event_id]
        end

        def scope_user(user)
          return nil unless ensure_initialized?

          current_scope.user = user ? SentryDsn.map_user(user) : nil
          nil
        end
        alias set_user scope_user

        def add_breadcrumb(crumb)
          return nil unless ensure_initialized?

          current_scope.add_breadcrumb(crumb)
          nil
        end

        def with_scope
          previous = current_scope
          isolated = previous.clone_scope
          Thread.current[@scope_key] = isolated
          yield isolated
        ensure
          Thread.current[@scope_key] = previous
        end

        def flushed?(_timeout_ms = nil)
          return true unless @initialized

          result = @last_flush_ok
          @last_flush_ok = true
          result
        end
        alias flush flushed?

        private

        def current_scope
          Thread.current[@scope_key] ||= SentryScope.new
        end

        def ensure_initialized?
          dsn = ENV.fetch('SENTRY_DSN', nil)
          return false if dsn.to_s.empty?
          return true if @initialized

          @parsed_dsn = SentryDsn.parse(dsn)
          @environment = resolve_environment
          @traces_sample_rate = SentryDsn.parse_traces_sample_rate(ENV.fetch('SENTRY_TRACES_SAMPLE_RATE', nil))
          @initialized = true
        end

        def resolve_environment
          env = ENV.fetch('SENTRY_ENVIRONMENT', nil)
          env = ENV.fetch('NODE_ENV', nil) if env.to_s.empty?
          env.to_s.empty? ? nil : env
        end

        def build_event(level, context, extra_fields)
          ctx = context.is_a?(Hash) ? context : {}
          base = { event_id: SecureRandom.hex(16), timestamp: Time.now.utc.to_f, platform: 'ruby',
                   level:, environment: @environment }
          base.merge(scope_fields(ctx), extra_fields).compact
        end

        def scope_fields(ctx)
          scope = current_scope
          tags = scope.tags.merge(ctx[:tags] || {})
          extra = merged_extra(scope, ctx)
          { tags: tags.empty? ? nil : tags, user: ctx[:user] ? SentryDsn.map_user(ctx[:user]) : scope.user,
            extra: extra.empty? ? nil : extra,
            breadcrumbs: scope.breadcrumbs.empty? ? nil : { values: scope.breadcrumbs.dup } }
        end

        def merged_extra(scope, ctx)
          extra = scope.extra.merge(ctx[:extra] || {})
          extra[:request] = ctx[:request] if ctx[:request]
          extra
        end

        def send_envelope(event)
          body = SentryDsn.build_envelope(@parsed_dsn[:dsn], event)
          headers = { 'Content-Type' => 'application/x-sentry-envelope',
                      'X-Sentry-Auth' => @parsed_dsn[:auth_header] }
          Molecule::HTTP.post(@parsed_dsn[:envelope_url], body, headers:, responseType: 'text')
        rescue StandardError
          @last_flush_ok = false
        end
      end
    end
  end
end
