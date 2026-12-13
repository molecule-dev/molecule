# frozen_string_literal: true

require 'json'
require 'time'
require 'uri'
require_relative '../../bond'

module Molecule
  module Providers
    module ErrorTracking
      # Sentry DSN parsing, sample rate validation, and envelope/event serialization.
      module SentryDsn
        SDK_CLIENT = 'molecule-ruby/1.0'

        module_function

        def parse(dsn)
          uri = URI.parse(dsn.to_s)
          raise ArgumentError, 'Invalid Sentry DSN' unless uri.is_a?(URI::HTTP) && !uri.user.to_s.empty?

          prefix, project_id = split_dsn_path(uri.path)
          { dsn:, envelope_url: envelope_url(uri, prefix, project_id),
            auth_header: auth_header(uri.user, uri.password), project_id: }
        end

        def split_dsn_path(path)
          segments = path.split('/').reject(&:empty?)
          project_id = segments.pop
          raise ArgumentError, 'Invalid Sentry DSN: missing project id' if project_id.to_s.empty?

          [segments.empty? ? '' : "/#{segments.join('/')}", project_id]
        end

        def envelope_url(uri, prefix, project_id)
          default_port = uri.scheme == 'https' ? 443 : 80
          port_part = uri.port && uri.port != default_port ? ":#{uri.port}" : ''
          "#{uri.scheme}://#{uri.host}#{port_part}#{prefix}/api/#{project_id}/envelope/"
        end

        def auth_header(public_key, secret_key)
          parts = ['Sentry sentry_version=7', "sentry_client=#{SDK_CLIENT}", "sentry_key=#{public_key}"]
          parts << "sentry_secret=#{secret_key}" unless secret_key.to_s.empty?
          parts.join(', ')
        end

        def parse_traces_sample_rate(raw)
          return nil if raw.to_s.empty?

          rate = Float(raw, exception: false)
          return rate if rate&.finite? && rate.between?(0, 1)

          Bond.logger.warn(
            %(error-tracking: SENTRY_TRACES_SAMPLE_RATE must be a number between 0 and 1 — got "#{raw}"; ) \
            'tracing disabled.'
          )
          nil
        end

        def map_user(user)
          return nil unless user.is_a?(Hash)

          { id: user[:id], email: user[:email], username: user[:username],
            ip_address: user[:ipAddress] || user[:ip_address] }.compact
        end

        def build_envelope(dsn, event)
          header = JSON.generate(event_id: event.fetch(:event_id), dsn:, sent_at: Time.now.utc.iso8601(3))
          item_header = JSON.generate(type: 'event')
          "#{header}\n#{item_header}\n#{JSON.generate(event)}"
        end

        def exception_payload(error)
          if error.is_a?(Exception)
            frames = (error.backtrace || []).reverse.map { |line| parse_frame(line) }
            name = error.instance_of?(RuntimeError) ? 'Error' : error.class.name
            entry = { type: name, value: error.message }
            entry[:stacktrace] = { frames: } unless frames.empty?
            { values: [entry] }
          else
            { values: [{ type: 'Error', value: error.to_s }] }
          end
        end

        def parse_frame(line)
          match = /\A(.+):(\d+)(?::in [`'](.+)')?\z/.match(line)
          return { filename: line } unless match

          { filename: match[1], lineno: match[2].to_i, function: match[3] }.compact
        end
      end
    end
  end
end
