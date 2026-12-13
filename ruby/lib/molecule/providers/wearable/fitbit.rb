# frozen_string_literal: true

require 'base64'
require_relative 'fitbit_mapper'

module Molecule
  module Providers
    module Wearable
      # Fitbit Web API wearable provider with OAuth 2.0 PKCE and token rotation.
      class Fitbit < Base
        PROVIDER_NAME = 'fitbit'
        LABEL = 'Fitbit'
        DEFAULT_API_BASE_URL = 'https://api.fitbit.com/1'
        DEFAULT_AUTHORIZE_URL = 'https://www.fitbit.com/oauth2/authorize'
        DEFAULT_TOKEN_URL = 'https://api.fitbit.com/oauth2/token'
        DEFAULT_REVOKE_URL = 'https://api.fitbit.com/oauth2/revoke'
        DEFAULT_TIMEOUT_MS = 15_000
        DEFAULT_SCOPES = %w[activity heartrate sleep weight profile].freeze

        def initialize(env: ENV, **options)
          super
          @code_verifier_store = options[:codeVerifierStore]
        end

        def start_authorize
          unless @code_verifier_store
            raise 'Fitbit bond requires `codeVerifierStore` to call startAuthorize. ' \
                  'Provide one or drive the OAuth flow yourself.'
          end

          verifier = Codec.base64_url_encode(@random_bytes.call(32))
          state = Codec.base64_url_encode(@random_bytes.call(16))
          challenge = Codec.sha256_base64_url(verifier)
          @code_verifier_store.put(state, verifier)
          { url: authorize_url_for(state, challenge), state: }
        end

        def connect(user_id, code)
          unless @code_verifier_store
            raise 'Fitbit bond requires `codeVerifierStore` to call connect(userId, code), ' \
                  'or use connectWithVerifier(userId, code, verifier).'
          end

          verifier = @code_verifier_store.take(code)
          raise 'Fitbit connect failed: no PKCE verifier found for supplied code.' if verifier.to_s.empty?

          connect_with_verifier(user_id, code, verifier)
        end

        def connect_with_verifier(user_id, code, verifier)
          params = { grant_type: 'authorization_code', code:, redirect_uri: @redirect_uri, code_verifier: verifier }
          token_resp = call_token_endpoint(params, 'connect')
          connection = build_connection(user_id, token_resp, token_resp[:user_id] || '')
          @credentials_store.write(PROVIDER_NAME, connection)
          connection
        end

        def get_daily_activity(user_id, date)
          url = "#{@api_base_url}/user/-/activities/date/#{encode_segment(date)}.json"
          data = with_auth('getDailyActivity', user_id) { |token| Molecule::HTTP.get(url, **authed_options(token)) }
          FitbitMapper.from_fitbit_activity(date, data)
        end

        def get_daily_sleep(user_id, date)
          url = "#{@api_base_url}/user/-/sleep/date/#{encode_segment(date)}.json"
          data = with_auth('getDailySleep', user_id) { |token| Molecule::HTTP.get(url, **authed_options(token)) }
          FitbitMapper.from_fitbit_sleep(date, data)
        end

        def get_daily_heart_rate(user_id, date)
          url = "#{@api_base_url}/user/-/activities/heart/date/#{encode_segment(date)}/1d.json"
          data = with_auth('getDailyHeartRate', user_id) { |token| Molecule::HTTP.get(url, **authed_options(token)) }
          FitbitMapper.from_fitbit_heart_rate(date, data)
        end

        def get_weight(user_id, range)
          url = "#{@api_base_url}/user/-/body/log/weight/date/#{encode_segment(range[:start])}/" \
                "#{encode_segment(range[:end])}.json"
          data = with_auth('getWeight', user_id) { |token| Molecule::HTTP.get(url, **authed_options(token)) }
          FitbitMapper.from_fitbit_weight(data)
        end

        private

        def client_id
          id = @options.key?(:clientId) ? @options[:clientId] : @env['OAUTH_FITBIT_CLIENT_ID']
          raise 'Fitbit bond is missing OAUTH_FITBIT_CLIENT_ID (or clientId option).' if id.to_s.empty?

          id
        end

        def client_secret
          @options.key?(:clientSecret) ? @options[:clientSecret] : @env['OAUTH_FITBIT_CLIENT_SECRET']
        end

        def token_auth
          id = client_id
          secret = client_secret
          headers = { 'content-type' => 'application/x-www-form-urlencoded', 'accept' => 'application/json' }
          if secret && !secret.empty?
            headers['authorization'] = "Basic #{Base64.strict_encode64("#{id}:#{secret}")}"
            return [headers, nil]
          end

          [headers, id]
        end

        def build_token_request(params)
          headers, client_id_body = token_auth
          payload = client_id_body ? { client_id: client_id_body }.merge(params) : params
          [headers, Codec.form_encode(payload)]
        end

        def revoke_token_best_effort(connection)
          headers, = token_auth
          body = Codec.form_encode({ token: connection[:accessToken] })
          Molecule::HTTP.post(@revoke_url, body, headers:, timeout: @timeout_ms)
        rescue StandardError => e
          Molecule::Logger.error('Fitbit revoke failed', sanitize_error('disconnect', e))
        end

        def authed_options(access_token)
          { headers: { 'accept' => 'application/json', 'accept-language' => 'metric',
                       'authorization' => "Bearer #{access_token}" }, timeout: @timeout_ms }
        end

        def authorize_url_for(state, challenge)
          build_authorize_url(client_id:, response_type: 'code', code_challenge: challenge,
                              code_challenge_method: 'S256', scope: @scopes.join(' '),
                              redirect_uri: @redirect_uri, state:)
        end
      end
    end
  end
end
