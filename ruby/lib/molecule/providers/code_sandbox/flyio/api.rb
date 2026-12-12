# frozen_string_literal: true

require 'json'
require 'uri'
require_relative 'http_transport'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # An error from the Fly Machines API carrying HTTP status, body, method, and path.
        class FlyApiError < CausedError
          attr_reader :status, :body, :method, :path

          def initialize(method, path, status, body, cause: :inherit)
            @status = status
            @body = body.to_s
            @method = method.to_s
            @path = path.to_s
            message = Support.translate(
              'codeSandbox.flyio.error.apiError',
              { method: @method, path: @path, status: @status.to_s, error: @body },
              default: 'Fly API {{method}} {{path}}: {{status}} {{error}}'
            )
            super(message, cause:)
          end
        end

        # Retry policy, URL normalization, and process-wide request pacing for the Fly API.
        module Api
          DEFAULT_REQUEST_TIMEOUT_MS = 30_000
          DEFAULT_ATTEMPTS = 4
          MAX_RETRY_DELAY_MS = 10_000
          DEFAULT_MIN_REQUEST_GAP_MS = 220

          @pacer_mutex = Mutex.new
          @last_request_at = 0

          module_function

          def retryable_status?(status)
            status.zero? || status == 429 || status >= 500
          end

          def retry_delay_ms(attempt, retry_after = nil)
            parsed = parse_retry_after_ms(retry_after)
            return parsed if parsed

            [1000 * (2**(attempt - 1)), MAX_RETRY_DELAY_MS].min
          end

          def parse_retry_after_ms(retry_after)
            return nil if retry_after.nil?

            trimmed = retry_after.to_s.strip
            return nil if trimmed.empty?

            seconds = Float(trimmed)
            return nil unless seconds.finite? && seconds >= 0

            clamped = [seconds * 1000, MAX_RETRY_DELAY_MS].min
            clamped == clamped.to_i ? clamped.to_i : clamped
          rescue ArgumentError, TypeError
            nil
          end

          def normalize_api_url(value)
            raw = value.to_s.strip
            return 'https://api.machines.dev/v1' if raw.empty?

            without_slash = raw.sub(%r{/+\z}, '')
            uri = parse_absolute_http_uri(without_slash, raw)
            uri.path.empty? || uri.path == '/' ? "#{without_slash}/v1" : without_slash
          end

          def parse_absolute_http_uri(without_slash, raw)
            uri = URI.parse(without_slash)
            return uri if uri.is_a?(URI::HTTP) && uri.host && !uri.host.empty?

            raise URI::InvalidURIError, 'not an absolute HTTP(S) URL'
          rescue URI::InvalidURIError => e
            raise_bad_api_url!(raw, e)
          end

          def raise_bad_api_url!(raw, error)
            raise CausedError.new(
              Support.translate('codeSandbox.flyio.error.badApiUrl', { value: raw },
                                default: 'Invalid Fly API URL "{{value}}" — expected an absolute URL.'),
              cause: error
            )
          end

          def min_request_gap_ms(env = ENV)
            raw = env['FLY_API_MIN_REQUEST_GAP_MS']
            return DEFAULT_MIN_REQUEST_GAP_MS if raw.nil? || raw.to_s.strip.empty?

            value = Float(raw)
            value.finite? && value >= 0 ? value : DEFAULT_MIN_REQUEST_GAP_MS
          rescue ArgumentError, TypeError
            DEFAULT_MIN_REQUEST_GAP_MS
          end

          def pace_fly_request(sleeper = nil, env: ENV, now: nil)
            @pacer_mutex.synchronize do
              gap = min_request_gap_ms(env)
              current = Support.now_ms(now)
              wait = [@last_request_at + gap - current, 0].max
              Support.sleep_ms(wait, sleeper) if wait.positive?
              @last_request_at = Support.now_ms(now)
            end
          end

          def reset_fly_pacer_for_tests
            @pacer_mutex.synchronize { @last_request_at = 0 }
          end
        end

        # Helper methods for request context parsing and JSON response decoding in FlyApiClient.
        module ApiRequestHelpers
          private

          def resolve_token!
            value = @token.respond_to?(:call) ? @token.call : @token
            return value if value && !value.to_s.empty?

            raise Support.translate(
              'codeSandbox.flyio.error.noToken', nil,
              default: 'No Fly API token — set FLY_API_TOKEN (or FLY_ACCESS_TOKEN), or pass config.apiToken.'
            )
          end

          def request_context(path, options)
            basic_request_context(path, options).merge(retry_request_context(options))
          end

          def basic_request_context(path, options)
            {
              path:, method: (options[:method] || 'GET').to_s.upcase,
              attempts: options[:attempts] || Api::DEFAULT_ATTEMPTS,
              body: options.key?(:body) ? options[:body] : :unset,
              timeout_ms: Support.fetch_opt(options, :timeoutMs, :timeout_ms) || @timeout_ms,
              signal: options[:signal]
            }
          end

          def retry_request_context(options)
            {
              null_on: Array(Support.fetch_opt(options, :nullOn, :null_on)),
              require_json: Support.fetch_opt(options, :requireJson, :require_json) || false,
              retry_statuses: Array(Support.fetch_opt(options, :retryStatuses, :retry_statuses)),
              retry_when: Support.fetch_opt(options, :retryWhen, :retry_when),
              reconcile: options[:reconcile]
            }
          end

          def build_fetch_opts(ctx, token)
            headers = { 'Authorization' => "Bearer #{token}" }
            opts = { method: ctx[:method], headers:, timeout_ms: ctx[:timeout_ms], signal: ctx[:signal] }
            unless ctx[:body] == :unset || ctx[:body].nil?
              headers['Content-Type'] = 'application/json'
              opts[:body] = JSON.generate(ctx[:body])
            end
            opts
          end

          def handle_success_response(ctx, res)
            text = res[:text].to_s
            return { done: true, value: nil } if text.strip.empty? && !ctx[:require_json]

            { done: true, value: parse_json_body!(ctx, res[:status], text) }
          end

          def parse_json_body!(ctx, status, text)
            parsed = JSON.parse(text, symbolize_names: true)
            raise JSON::ParserError, 'Null JSON response' if ctx[:require_json] && parsed.nil?

            parsed
          rescue JSON::ParserError => e
            raise FlyApiError.new(ctx[:method], ctx[:path], status, "Invalid JSON response: #{text[0, 500]}", cause: e)
          end
        end

        # Thin retrying JSON HTTP client for the Fly Machines REST API.
        class FlyApiClient
          include ApiRequestHelpers

          attr_reader :sleeper, :env, :now, :logger, :fetch_impl

          def initialize(options = {}, **kwargs)
            opts = (options.is_a?(Hash) ? options.dup : {}).merge(kwargs)
            @token = opts[:token]
            configure_transport(opts)
            @env = opts[:env] || ENV
            @now = opts[:now]
            @logger = opts[:logger]
          end

          def sleep(milliseconds)
            Support.sleep_ms(milliseconds, @sleeper)
          end

          def request(path, **options)
            token = resolve_token!
            execute_attempts(request_context(path, options), token)
          end

          private

          def configure_transport(opts)
            @base_url = Api.normalize_api_url(opts[:base_url] || opts[:baseUrl])
            @timeout_ms = opts[:timeout_ms] || opts[:timeoutMs] || Api::DEFAULT_REQUEST_TIMEOUT_MS
            @fetch_impl = opts[:fetch] || opts[:fetchImpl] || opts[:http]
            @sleeper = opts[:sleeper] || opts[:sleep]
          end

          def execute_attempts(ctx, token)
            last_error = nil
            (1..ctx[:attempts]).each do |attempt|
              outcome = run_single_attempt(ctx, token)
              return outcome[:value] if outcome[:done]

              last_error = outcome[:error]
              status, value = settle_failed_attempt(ctx, outcome, attempt)
              return value if status == :recovered
              break if status == :stop
            end
            raise(last_error || FlyApiError.new(ctx[:method], ctx[:path], 0, 'unknown failure'))
          end

          def settle_failed_attempt(ctx, outcome, attempt)
            recovered = maybe_reconcile(ctx, outcome)
            return [:recovered, recovered[:value]] if recovered[:done]
            return [:stop, nil] unless retryable_outcome?(ctx, outcome) && attempt < ctx[:attempts]

            pause_before_retry(ctx, outcome, attempt)
            [:retry, nil]
          end

          def run_single_attempt(ctx, token)
            Support.check_aborted!(ctx[:signal])
            Api.pace_fly_request(@sleeper, env: @env, now: @now)
            Support.check_aborted!(ctx[:signal])
            perform_http_call(ctx, token)
          rescue FlyApiError
            raise
          rescue StandardError => e
            Support.check_aborted!(ctx[:signal])
            { done: false, status: 0, retry_after: nil,
              error: FlyApiError.new(ctx[:method], ctx[:path], 0, e.message, cause: e) }
          end

          def perform_http_call(ctx, token)
            res = HttpTransport.invoke(@fetch_impl, "#{@base_url}#{ctx[:path]}", build_fetch_opts(ctx, token))
            return handle_success_response(ctx, res) if res[:status].between?(200, 299)
            return { done: true, value: nil } if ctx[:null_on].include?(res[:status])

            build_error_outcome(ctx, res)
          end

          def build_error_outcome(ctx, res)
            retry_after = HttpTransport.header_value(res[:headers], 'retry-after')
            err = FlyApiError.new(ctx[:method], ctx[:path], res[:status], res[:text][0, 500])
            { done: false, status: res[:status], retry_after:, error: err }
          end

          def retryable_outcome?(ctx, outcome)
            return true if Api.retryable_status?(outcome[:status])
            return false unless ctx[:retry_statuses].include?(outcome[:status]) && outcome[:error]

            if ctx[:retry_when]
              ctx[:retry_when].call(outcome[:error]) ? true : false
            else
              true
            end
          end

          def maybe_reconcile(ctx, outcome)
            return { done: false } unless ctx[:reconcile] && outcome[:error] && retryable_outcome?(ctx, outcome)

            recovered = ctx[:reconcile].call(outcome[:error])
            recovered.nil? ? { done: false } : { done: true, value: recovered }
          end

          def pause_before_retry(ctx, outcome, attempt)
            delay = Api.retry_delay_ms(attempt, outcome[:retry_after])
            Support.log(@logger, :warn,
                        "Fly API transient failure on #{ctx[:method]} #{ctx[:path]} — retrying",
                        { attempt:, attempts: ctx[:attempts], status: outcome[:status], delay: })
            Support.sleep_ms(delay, @sleeper)
          end
        end
      end
    end
  end
end
