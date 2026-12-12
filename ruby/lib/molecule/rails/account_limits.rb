# frozen_string_literal: true

module Molecule
  # Apply both IP and account limits and report the tightest remaining budget.
  module AccountLimits
    private

    def limit_attempts
      if @user && @user.id == params[:id]
        enforce_limits('credential-change', [@user.id])
      else
        enforce_limits('auth', account_keys)
      end
    end

    def limit_email_change
      limit_attempts if request.request_parameters.key?('email')
    end

    def account_keys
      %w[username email].filter_map do |key|
        value = request.request_parameters[key]
        value.strip.presence if value.is_a?(String)
      end.uniq
    end

    def enforce_limits(scope, accounts, maximum = 10)
      limiter = Bond.require('rate-limit')
      buckets = { "auth:#{scope}:ip:#{request.remote_ip || 'unknown'}" => 60 }
      accounts.each { |value| buckets["auth:#{scope}:acct:#{value.downcase}"] = maximum }
      quotas = buckets.map do |key, max|
        limiter.consume(key, 1, { max: max, windowMs: 900_000 })
      end
      report_limits(quotas)
    end

    def report_limits(quotas)
      write_limit_headers(quotas)
      report_denial(quotas)
    end

    def write_limit_headers(quotas)
      tightest = quotas.min_by { |result| result[:remaining] }
      QuotaHeaders.for(tightest).each { |name, value| response.set_header(name, value) }
    end

    def report_denial(quotas)
      denied = quotas.reject { |result| result[:allowed] }
      return if denied.empty?

      response.set_header('Retry-After', denied.map { |result| result[:retryAfter] || 1 }.max.to_s)
      fail_with('tooManyRequests', 429)
    end
  end
end
