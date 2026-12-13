# frozen_string_literal: true

require 'json'
require 'uri'
require_relative '../../analytics'
require_relative '../../bond'
require_relative '../../http'
require_relative 'fcm_message'

module Molecule
  module Providers
    module Push
      # Firebase Cloud Messaging (FCM HTTP v1) native push notification provider.
      class Fcm
        TOKEN_REFRESH_SKEW = 60

        def initialize(config = nil)
          @creds = nil
          @token_cache = nil
          @mutex = Mutex.new
          configure(config) if config
        end

        def platform = 'fcm'

        def configure(config = nil)
          @creds = FcmMessage.resolve_credentials(config)
          clear_token_cache
          return if @creds

          Bond.logger.warn(
            'FCM push notifications disabled: set FCM_SERVICE_ACCOUNT_JSON or ' \
            'FCM_PROJECT_ID + FCM_CLIENT_EMAIL + FCM_PRIVATE_KEY'
          )
        end

        def clear_token_cache
          @mutex.synchronize { @token_cache = nil }
        end

        def send(token, payload, options = nil, now_sec: Time.now.to_i)
          creds = require_credentials
          access_token = fetch_access_token(creds)
          message = FcmMessage.build_fcm_message(token, payload, options, now_sec:)
          deliver_fcm(creds, access_token, message)
        rescue StandardError => e
          Molecule::Analytics.track_bond_failure(bond: 'push-notifications-fcm', operation: 'send', error: e)
          Bond.logger.error('FCM push send error')
          raise e
        end

        def send_many(tokens, payload, options = nil)
          tokens.map do |token|
            { token:, result: send(token, payload, options) }
          rescue StandardError => e
            { token:, error: e }
          end
        end

        private

        def require_credentials
          configure unless @creds
          return @creds if @creds

          raise 'FCM push notifications not configured. Set FCM_SERVICE_ACCOUNT_JSON or ' \
                'FCM_PROJECT_ID, FCM_CLIENT_EMAIL, and FCM_PRIVATE_KEY.'
        end

        def fetch_access_token(creds)
          @mutex.synchronize do
            return @token_cache[:access_token] if token_valid?

            exchange_oauth_token(creds)
          end
        end

        def token_valid?
          @token_cache && Time.now.to_f < @token_cache[:expires_at] - TOKEN_REFRESH_SKEW
        end

        def exchange_oauth_token(creds)
          body = URI.encode_www_form(grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                                     assertion: FcmMessage.build_service_account_jwt(creds))
          headers = { 'content-type' => 'application/x-www-form-urlencoded' }
          res = Molecule::HTTP.post(creds[:tokenUri], body, headers:, responseType: 'text')
          store_oauth_token(res)
        rescue Molecule::HTTP::Error => e
          res = e.response || {}
          raise FcmPushError.new("FCM OAuth2 token exchange failed (#{res[:status]}): #{res[:data]}",
                                 res[:status].to_i, res[:data].to_s)
        end

        def store_oauth_token(res)
          data = JSON.parse(res[:data].to_s, symbolize_names: true)
          token = data[:access_token]
          unless token
            raise FcmPushError.new('FCM OAuth2 token response missing access_token.',
                                   res[:status].to_i, res[:data].to_s)
          end

          expires_in = data[:expires_in].is_a?(Numeric) ? data[:expires_in] : 3600
          @token_cache = { access_token: token, expires_at: Time.now.to_f + expires_in }
          token
        end

        def deliver_fcm(creds, access_token, message)
          url = "#{creds[:endpointBaseUrl]}/v1/projects/#{URI.encode_uri_component(creds[:projectId])}/messages:send"
          headers = { 'authorization' => "Bearer #{access_token}", 'content-type' => 'application/json' }
          res = Molecule::HTTP.post(url, JSON.generate(message), headers:, responseType: 'text')
          { statusCode: res[:status], headers: res[:headers] || {}, body: res[:data].to_s }
        rescue Molecule::HTTP::Error => e
          raise build_fcm_error(e.response || {})
        end

        def build_fcm_error(res)
          http_status = res[:status].to_i
          clear_token_cache if http_status == 401
          FcmMessage.build_push_error(http_status, res[:data].to_s)
        end
      end
    end
  end
end
