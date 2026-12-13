# frozen_string_literal: true

require 'json'
require 'securerandom'
require_relative '../../http'
require_relative '../../logger'

module Molecule
  module Providers
    module Ai
      # Shared HTTP error mapping and payload inspection for AI chat bonds.
      module Errors
        CONTEXT_RE = /context.*length|maximum context|too many tokens|prompt is too long|Range of input/i
        INVALID_PARAM_RE = /InvalidParameter/i
        OVERLOAD_RE = /overload|capacity|503|529/i
        RATE_RE = /rate.?limit|429|quota/i
        CREDIT_MSG = 'AI service is unavailable — provider credit balance too low.'
        IMG_MSG = 'AI image attachment was rejected — check image format and size.'
        LOCAL_404 = 'Local AI endpoint or model not found. Is the server running and the model pulled?'
        CTX_MSG = "Conversation too long for the model's context window."
        CTX_COMPACT_MSG = "#{CTX_MSG} Use /compact to free space, or start a new conversation.".freeze
        ALIBABA_CTX_MSG = 'Input too long for model context window.'
        SHORT_CTX_VENDORS = %w[openai local].freeze
        BAD_REQ = 'AI request was invalid — check the model and request parameters.'

        module_function

        def stream_error_event(detail)
          message = if OVERLOAD_RE.match?(detail)
                      'AI service is temporarily overloaded. Please try again in a moment.'
                    elsif RATE_RE.match?(detail)
                      'AI rate limit exceeded. Please try again shortly.'
                    else
                      'AI service error. Please try again.'
                    end
          { type: 'error', message:, errorKey: 'ai.error.apiError' }
        end

        def http_error_message(status, detail, vendor = nil)
          vendor_error(status, detail, vendor) || standard_message(status, detail, vendor)
        end

        STATUS_MESSAGES = {
          429 => 'AI rate limit exceeded. Please try again shortly.',
          401 => 'AI service configuration error.', 403 => 'AI service configuration error.',
          402 => CREDIT_MSG,
          502 => 'AI service is temporarily overloaded. Please try again in a moment.',
          503 => 'AI service is temporarily overloaded. Please try again in a moment.',
          529 => 'AI service is temporarily overloaded. Please try again in a moment.'
        }.freeze

        VENDOR_400_RULES = {
          'anthropic' => [/credit balance|billing/i, CREDIT_MSG],
          'xai' => [/invalid_image/i, IMG_MSG]
        }.freeze

        def vendor_error(status, detail, vendor)
          status_msg = vendor_status_error(status, vendor)
          return status_msg if status_msg
          return nil unless status == 400

          pattern, message = VENDOR_400_RULES[vendor]
          message if pattern&.match?(detail)
        end

        def vendor_status_error(status, vendor)
          return LOCAL_404 if vendor == 'local' && status == 404
          return deepseek_auth_error(status) if vendor == 'deepseek' && [401, 403].include?(status)

          nil
        end

        def deepseek_auth_error(status)
          "AI service configuration error (HTTP #{status}) — the API key was rejected."
        end

        def standard_message(status, detail, vendor = nil)
          if status == 400
            return CONTEXT_RE.match?(detail) || INVALID_PARAM_RE.match?(detail) ? context_message(vendor) : BAD_REQ
          end

          STATUS_MESSAGES.fetch(status, 'AI service error. Please try again.')
        end

        def context_message(vendor)
          return ALIBABA_CTX_MSG if vendor == 'alibaba'

          SHORT_CTX_VENDORS.include?(vendor) ? CTX_MSG : CTX_COMPACT_MSG
        end

        def parse_detail(body, status)
          parsed = JSON.parse(body)
          extract_message(parsed) || "HTTP #{status}"
        rescue JSON::ParserError
          body.length.between?(1, 199) ? body : "HTTP #{status}"
        end

        def extract_message(parsed)
          err = parsed['error']
          return err['message'] if err.is_a?(Hash) && err['message']
          return err if err.is_a?(String) && !err.empty?

          parsed['message']
        end

        def parse_code(body)
          parsed = JSON.parse(body)
          err = parsed['error']
          return (err['code'] || err['type'] || err['status']).to_s if err.is_a?(Hash)

          parsed['code'].to_s
        rescue JSON::ParserError
          ''
        end
      end

      # Shared HTTP retry transport for all AI chat provider bonds.
      module Transport
        DEFAULT_TIMEOUT_MS = 300_000

        module_function

        def stream_error_event(detail) = Errors.stream_error_event(detail)
        def http_error_message(status, detail, vendor = nil) = Errors.http_error_message(status, detail, vendor)
        def parse_error_detail(body, status) = Errors.parse_detail(body, status)
        def parse_error_code(body) = Errors.parse_code(body)

        def retry_delay_ms(headers, attempt)
          raw = header(headers, 'retry-after')
          secs = raw && /\A\d+\z/.match?(raw.strip) ? raw.strip.to_i : nil
          base = secs ? [secs * 1000, 60_000].min : [1000 * (2**attempt), 30_000].min
          [base, secs]
        end

        def header(headers, name)
          return nil unless headers.is_a?(Hash)

          _, value = headers.find { |k, _| k.to_s.downcase == name.downcase }
          value
        end

        def post_with_retries(url:, body:, headers:, opts:)
          max = opts.fetch(:max_retries, 3)
          retry_on = opts.fetch(:retry_statuses, [429, 503])
          response = nil
          (max + 1).times do |attempt|
            response = single_post(url, body, headers, opts)
            return response unless should_retry?(response, retry_on, opts)

            break unless backoff_attempt(response, attempt, max, opts)
          end
          response
        end

        def backoff_attempt(response, attempt, max, opts)
          will_retry = attempt < max
          wait_ms, secs = retry_delay_ms(response[:headers], attempt)
          notify_rate_limit(opts, status: response[:status], attempt:, will_retry:, wait_ms:, secs:)
          opts.fetch(:sleeper).call(wait_ms / 1000.0) if will_retry
          will_retry
        end

        def should_retry?(response, retry_on, opts)
          status = response.fetch(:status)
          return false unless retry_on.include?(status)
          return true unless status == 429 && opts[:quota_fail_fast]

          !opts[:quota_fail_fast].call(response[:data].to_s)
        end

        def notify_rate_limit(opts, info)
          cb = opts[:on_rate_limit]
          return unless cb

          payload = { provider: opts[:provider], model: opts[:model], status: info[:status],
                      attempt: info[:attempt] + 1, willRetry: info[:will_retry],
                      retryInMs: info[:will_retry] ? info[:wait_ms] : 0 }
          payload[:retryAfterSeconds] = info[:secs] if info[:secs]
          cb.call(payload)
        rescue StandardError
          nil
        end

        def single_post(url, body, headers, opts)
          Molecule::HTTP.post(url, body, headers:, timeout: opts.fetch(:timeout_ms, DEFAULT_TIMEOUT_MS),
                                         responseType: 'text', redirect: opts.fetch(:redirect, 'error'))
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          e.response
        end
      end
    end
  end
end
