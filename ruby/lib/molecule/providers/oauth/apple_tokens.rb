# frozen_string_literal: true

require 'jwt'
require 'openssl'
require 'uri'
require_relative '../../analytics'
require_relative '../../http'
require_relative 'jwk_rsa'

module Molecule
  module Providers
    module OAuth
      # Carries Apple's typed HTTP 400 invalid_grant rejection from exchangeCodeForTokens to verify.
      class AppleRejectionError < Error
        attr_reader :response

        def initialize(message, response:)
          @response = response
          super(message, response[:status])
        end
      end

      # ES256 client-secret minting and /auth/token exchange for Sign in with Apple.
      class AppleTokenClient
        APPLE_TOKEN_URL = 'https://appleid.apple.com/auth/token'
        APPLE_ISSUER = 'https://appleid.apple.com'
        MAX_LIFETIME = 15_777_000
        DEFAULT_LIFETIME = 300
        TOKEN_HEADERS = { 'accept' => 'application/json', 'content-type' => 'application/x-www-form-urlencoded' }.freeze
        HTTP_OPTIONS = { redirect: 'error', timeout: 15_000 }.freeze

        def initialize(env: ENV, now: -> { Time.now.to_i })
          @env = env
          @now = now
        end

        def create_client_secret(team_id:, client_id:, key_id:, private_key:, lifetime_seconds: DEFAULT_LIFETIME)
          validate_secret_inputs(team_id, client_id, key_id, private_key, lifetime_seconds)
          sign_client_secret(team_id, client_id, key_id, private_key, lifetime_seconds)
        end

        def request_tokens(operation, grant)
          credentials = []
          failure = 'OAuthConfigurationError'
          body = build_token_body(grant, credentials)
          failure = 'OAuthTransportError'
          data = Molecule::HTTP.post(APPLE_TOKEN_URL, body, **HTTP_OPTIONS, headers: TOKEN_HEADERS).fetch(:data)
          failure = 'OAuthResponseError'
          validate_token_data(operation, data)
        rescue StandardError => e
          handle_token_error(operation, e, credentials, failure)
        end

        def invalid_grant_error?(error)
          response = error.response if error.respond_to?(:response)
          response.is_a?(Hash) && response[:status] == 400 && response[:data].is_a?(Hash) &&
            response[:data][:error] == 'invalid_grant'
        end

        def require_env(name)
          value = JwkRsa.present(@env[name])
          raise Error, "#{name} is not configured." unless value

          value
        end

        private

        def validate_secret_inputs(team_id, client_id, key_id, private_key, lifetime)
          unless [team_id, client_id, key_id, private_key].all? { |val| JwkRsa.present(val) }
            raise Error, 'Apple client secret requires teamId, clientId, keyId, and privateKey.'
          end
          return if lifetime.is_a?(Integer) && lifetime.positive? && lifetime <= MAX_LIFETIME

          raise Error, "Apple client secret lifetimeSeconds must be > 0 and <= #{MAX_LIFETIME}."
        end

        def sign_client_secret(team_id, client_id, key_id, private_key, lifetime)
          issued_at = @now.call
          pem = private_key.include?('\\n') ? private_key.gsub('\\n', "\n") : private_key
          payload = { iss: team_id, iat: issued_at, exp: issued_at + lifetime, aud: APPLE_ISSUER, sub: client_id }
          JWT.encode(payload, OpenSSL::PKey.read(pem), 'ES256', { 'typ' => 'JWT', 'kid' => key_id })
        rescue StandardError
          raise Error, 'Failed to sign Apple client-secret JWT.'
        end

        def build_token_body(grant, credentials)
          client_id = require_env('OAUTH_APPLE_CLIENT_ID')
          secret = create_client_secret(team_id: require_env('OAUTH_APPLE_TEAM_ID'), client_id:,
                                        key_id: require_env('OAUTH_APPLE_KEY_ID'),
                                        private_key: require_env('OAUTH_APPLE_PRIVATE_KEY'))
          credentials.push(secret, grant[:code] || grant[:refresh_token])
          URI.encode_www_form({ client_id:, client_secret: secret }.merge(grant))
        end

        def validate_token_data(operation, data)
          valid_access = data.is_a?(Hash) && JwkRsa.present(data[:access_token])
          valid_id = operation != 'exchangeCodeForTokens' || (data.is_a?(Hash) && JwkRsa.present(data[:id_token]))
          raise Error, 'Apple token response is missing credentials' unless valid_access && valid_id

          data
        end

        def handle_token_error(operation, error, credentials, failure)
          safe = JwkRsa.sanitize_error(error, credentials)
          rejected = invalid_grant_error?(error)
          track_failure(operation, rejected ? 'OAuthGrantRejected' : failure)
          if operation == 'exchangeCodeForTokens' && rejected
            raise AppleRejectionError.new(safe.message, response: { status: 400, data: { error: 'invalid_grant' } }),
                  cause: nil
          end

          raise safe, cause: nil
        end

        def track_failure(operation, name)
          Molecule::Analytics.track_bond_failure(bond: 'oauth-apple', operation:,
                                                 error: { name:, message: 'Apple token request failed' })
        end
      end
    end
  end
end
