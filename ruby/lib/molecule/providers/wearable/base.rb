# frozen_string_literal: true

require 'base64'
require 'digest'
require 'securerandom'
require 'time'
require 'uri'
require_relative '../../http'
require_relative '../../logger'

module Molecule
  module Providers
    module Wearable
      # Shared encoding, timestamp, and numeric helpers for wearable providers.
      module Codec
        DATE_ONLY = /\A\d{4}-\d{2}-\d{2}\z/
        MAX_DATE_MS = 8.64e15

        module_function

        def base64_url_encode(bytes)
          raw = bytes.is_a?(Array) ? bytes.pack('C*') : bytes.to_s
          Base64.urlsafe_encode64(raw, padding: false)
        end

        def sha256_base64_url(input)
          Base64.urlsafe_encode64(Digest::SHA256.digest(input.to_s), padding: false)
        end

        def form_encode(params)
          params.map { |key, value| "#{Molecule::HTTP.encode(key)}=#{Molecule::HTTP.encode(value)}" }.join('&')
        end

        def parse_ms(value)
          return nil unless value.is_a?(String) && !value.empty?

          time = DATE_ONLY.match?(value) ? Time.iso8601("#{value}T00:00:00Z") : Time.parse(value)
          ms = (time.to_r * 1000).to_i
          ms.abs > MAX_DATE_MS ? nil : ms
        rescue ArgumentError
          nil
        end

        def iso(millis) = Time.at(Rational(millis, 1000)).utc.iso8601(3)

        def normalize_num(value)
          return value if value.is_a?(Integer)

          (value % 1).zero? ? value.to_i : value
        end

        def split_scopes(raw)
          return nil unless raw.is_a?(String) && !raw.empty?

          raw.split.reject(&:empty?)
        end
      end

      # Shared OAuth token refresh, 401 retry, and error sanitization helpers.
      module AuthFlow
        private

        def sanitize_error(scope, error)
          parts = ["#{self.class::LABEL} #{scope} failed"]
          status = response_status(error)
          parts << "status=#{status}" unless status.nil?
          code = error.code if error.respond_to?(:code)
          parts << "code=#{code}" if code && !code.to_s.empty?
          RuntimeError.new(parts.join(' '))
        end

        def response_status(error)
          response = error.response if error.respond_to?(:response)
          response[:status] if response.is_a?(Hash)
        end

        def unauthorized?(error) = response_status(error) == 401

        def with_auth(scope, user_id, &)
          connection, refreshed = prepare_connection(user_id)
          execute_authed(scope, connection, refreshed, &)
        end

        def prepare_connection(user_id)
          connection = load_connection(user_id)
          expires_at = connection[:expiresAt]
          return [connection, false] unless expires_at.is_a?(Numeric) && expires_at <= @now.call

          [refresh_access_token(connection), true]
        end

        def execute_authed(scope, connection, refreshed, &call)
          call.call(connection[:accessToken]).fetch(:data)
        rescue StandardError => e
          raise log_and_sanitize(scope, e), cause: nil if !unauthorized?(e) || refreshed

          retry_after_refresh(scope, connection, &call)
        end

        def retry_after_refresh(scope, connection)
          refreshed = refresh_access_token(connection)
          yield(refreshed[:accessToken]).fetch(:data)
        rescue StandardError => e
          if e.message.start_with?("#{self.class::LABEL} bond is missing ")
            Molecule::Logger.error("#{self.class::LABEL} #{scope} failed", e)
            raise
          end

          raise log_and_sanitize(scope, e), cause: nil
        end

        def log_and_sanitize(scope, error)
          sanitized = sanitize_error(scope, error)
          Molecule::Logger.error("#{self.class::LABEL} #{scope} failed", sanitized)
          sanitized
        end

        def call_token_endpoint(params, scope)
          headers, body = build_token_request(params)
          data = Molecule::HTTP.post(@token_url, body, headers:, timeout: @timeout_ms).fetch(:data)
          validate_token_payload(data, scope)
        rescue StandardError => e
          raise if e.message.start_with?("#{self.class::LABEL} #{scope} failed:",
                                         "#{self.class::LABEL} bond is missing ")

          raise sanitize_error(scope, e), cause: nil
        end

        def validate_token_payload(data, scope)
          valid = data.is_a?(Hash) && !data[:access_token].to_s.empty? && !data[:refresh_token].to_s.empty?
          raise "#{self.class::LABEL} #{scope} failed: malformed token response" unless valid

          data
        end
      end

      # Shared configuration, credentials store lifecycle, and authorize URL builder for wearables.
      class Base
        include AuthFlow

        def initialize(env: ENV, **options)
          @env = env
          @options = options
          validate_required_options(options)
          assign_endpoints(options)
          assign_runtime(options)
        end

        def provider_name = self.class::PROVIDER_NAME

        def refresh_connection(user_id)
          connection = load_connection(user_id)
          refresh_access_token(connection)
        rescue StandardError => e
          raise if e.message.start_with?("#{self.class::LABEL} ")

          raise sanitize_error('refresh', e), cause: nil
        end

        def disconnect(user_id)
          connection = safe_read_connection(user_id)
          revoke_token_best_effort(connection) if connection
          @credentials_store.remove(user_id, provider_name)
          nil
        end

        private

        def validate_required_options(options)
          label = self.class::LABEL
          raise "#{label} bond is missing required option: redirectUri" if options[:redirectUri].to_s.empty?
          raise "#{label} bond is missing required option: credentialsStore" unless options[:credentialsStore]
        end

        def assign_endpoints(options)
          @redirect_uri = options[:redirectUri]
          @credentials_store = options[:credentialsStore]
          @api_base_url = options[:apiBaseUrl] || self.class::DEFAULT_API_BASE_URL
          @authorize_url = options[:authorizeUrl] || self.class::DEFAULT_AUTHORIZE_URL
          @token_url = options[:tokenUrl] || self.class::DEFAULT_TOKEN_URL
          @revoke_url = options[:revokeUrl] || self.class::DEFAULT_REVOKE_URL
        end

        def assign_runtime(options)
          @timeout_ms = options[:timeoutMs] || self.class::DEFAULT_TIMEOUT_MS
          @scopes = options[:scopes] || self.class::DEFAULT_SCOPES
          @random_bytes = options[:randomBytes] || ->(size) { SecureRandom.random_bytes(size) }
          @now = options[:now] || -> { (Time.now.to_f * 1000).to_i }
        end

        def encode_segment(value) = URI.encode_uri_component(value.to_s)

        def load_connection(user_id)
          connection = @credentials_store.read(user_id, provider_name)
          raise "#{self.class::LABEL} connection not found for user '#{user_id}'" unless connection

          connection
        end

        def safe_read_connection(user_id)
          @credentials_store.read(user_id, provider_name)
        rescue StandardError => e
          Molecule::Logger.error("#{self.class::LABEL} disconnect read failed", sanitize_error('disconnect', e))
          nil
        end

        def refresh_access_token(connection)
          params = { grant_type: 'refresh_token', refresh_token: connection[:refreshToken] }
          token_resp = call_token_endpoint(params, 'token refresh')
          refreshed = merge_refreshed_connection(connection, token_resp)
          @credentials_store.write(provider_name, refreshed)
          refreshed
        end

        def merge_refreshed_connection(connection, token_resp)
          expires_in = token_resp[:expires_in]
          expires_at = expires_in.is_a?(Numeric) ? @now.call + (expires_in * 1000) : nil
          scopes = Codec.split_scopes(token_resp[:scope]) || connection[:scopes]
          connection.merge(accessToken: token_resp[:access_token], refreshToken: token_resp[:refresh_token],
                           expiresAt: expires_at, scopes:).compact
        end

        def build_connection(user_id, token_resp, provider_account_id)
          expires_in = token_resp[:expires_in]
          expires_at = expires_in.is_a?(Numeric) ? @now.call + (expires_in * 1000) : nil
          { userId: user_id, providerAccountId: provider_account_id,
            accessToken: token_resp[:access_token], refreshToken: token_resp[:refresh_token],
            expiresAt: expires_at, scopes: Codec.split_scopes(token_resp[:scope]),
            connectedAt: @now.call }.compact
        end

        def build_authorize_url(params)
          qs = Codec.form_encode(params)
          @authorize_url.include?('?') ? "#{@authorize_url}&#{qs}" : "#{@authorize_url}?#{qs}"
        end
      end
    end
  end
end
