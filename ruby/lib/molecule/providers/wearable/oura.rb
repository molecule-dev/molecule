# frozen_string_literal: true

require 'base64'
require_relative 'oura_mapper'

module Molecule
  module Providers
    module Wearable
      # Oura Cloud API v2 wearable provider with OAuth 2.0 token rotation.
      class Oura < Base
        PROVIDER_NAME = 'oura'
        LABEL = 'Oura'
        DEFAULT_API_BASE_URL = 'https://api.ouraring.com/v2'
        DEFAULT_AUTHORIZE_URL = 'https://cloud.ouraring.com/oauth/authorize'
        DEFAULT_TOKEN_URL = 'https://api.ouraring.com/oauth/token'
        DEFAULT_REVOKE_URL = 'https://api.ouraring.com/oauth/revoke'
        DEFAULT_TIMEOUT_MS = 15_000
        DEFAULT_SCOPES = %w[daily heartrate personal session].freeze

        def start_authorize
          state = Codec.base64_url_encode(@random_bytes.call(16))
          url = build_authorize_url(client_id:, response_type: 'code', redirect_uri: @redirect_uri,
                                    scope: @scopes.join(' '), state:)
          { url:, state: }
        end

        def connect(user_id, code)
          params = { grant_type: 'authorization_code', code:, redirect_uri: @redirect_uri }
          token_resp = call_token_endpoint(params, 'connect')
          connection = build_connection(user_id, token_resp, '')
          @credentials_store.write(PROVIDER_NAME, connection)
          connection
        end

        def get_daily_activity(user_id, date)
          enc = encode_segment(date)
          url = "#{@api_base_url}/usercollection/daily_activity?start_date=#{enc}&end_date=#{enc}"
          data = with_auth('getDailyActivity', user_id) { |token| Molecule::HTTP.get(url, **authed_options(token)) }
          entries = data[:data] || []
          entry = entries.find { |item| item[:day] == date } || entries.first
          OuraMapper.from_oura_activity(date, entry)
        end

        def get_daily_sleep(user_id, date)
          enc = encode_segment(date)
          url = "#{@api_base_url}/usercollection/sleep?start_date=#{enc}&end_date=#{enc}"
          data = with_auth('getDailySleep', user_id) { |token| Molecule::HTTP.get(url, **authed_options(token)) }
          OuraMapper.from_oura_sleep(date, data)
        end

        def get_daily_heart_rate(user_id, date)
          start_dt = encode_segment("#{date}T00:00:00+00:00")
          end_dt = encode_segment("#{date}T23:59:59+00:00")
          url = "#{@api_base_url}/usercollection/heartrate?start_datetime=#{start_dt}&end_datetime=#{end_dt}"
          data = with_auth('getDailyHeartRate', user_id) { |token| Molecule::HTTP.get(url, **authed_options(token)) }
          OuraMapper.from_oura_heart_rate(date, data)
        end

        def get_weight(_user_id, _range) = []

        private

        def client_id
          id = @options.key?(:clientId) ? @options[:clientId] : @env['OAUTH_OURA_CLIENT_ID']
          raise 'Oura bond is missing OAUTH_OURA_CLIENT_ID (or clientId option).' if id.to_s.empty?

          id
        end

        def client_secret
          secret = @options.key?(:clientSecret) ? @options[:clientSecret] : @env['OAUTH_OURA_CLIENT_SECRET']
          raise 'Oura bond is missing OAUTH_OURA_CLIENT_SECRET (or clientSecret option).' if secret.to_s.empty?

          secret
        end

        def token_auth_headers
          basic = Base64.strict_encode64("#{client_id}:#{client_secret}")
          { 'content-type' => 'application/x-www-form-urlencoded', 'accept' => 'application/json',
            'authorization' => "Basic #{basic}" }
        end

        def build_token_request(params)
          [token_auth_headers, Codec.form_encode(params)]
        end

        def revoke_token_best_effort(connection)
          body = Codec.form_encode({ access_token: connection[:accessToken] })
          Molecule::HTTP.post(@revoke_url, body, headers: token_auth_headers, timeout: @timeout_ms)
        rescue StandardError => e
          Molecule::Logger.error('Oura revoke failed', sanitize_error('disconnect', e))
        end

        def authed_options(access_token)
          { headers: { 'accept' => 'application/json', 'authorization' => "Bearer #{access_token}" },
            timeout: @timeout_ms }
        end
      end
    end
  end
end
