# frozen_string_literal: true

require 'uri'
require_relative 'apple_jwks'
require_relative 'apple_tokens'

module Molecule
  module Providers
    module OAuth
      # Sign in with Apple OAuth provider (ES256 client-secret JWT + RS256 ID token verification).
      class Apple
        SERVER_NAME = 'apple'
        APPLE_AUTHORIZATION_URL = 'https://appleid.apple.com/auth/authorize'
        DEFAULT_APPLE_SCOPE = 'name email'
        APPLE_TOKEN_URL = AppleTokenClient::APPLE_TOKEN_URL
        APPLE_ID_TOKEN_ISSUER = AppleClaimChecks::APPLE_ID_TOKEN_ISSUER
        APPLE_JWKS_URL = AppleJwks::APPLE_JWKS_URL
        APPLE_CLIENT_SECRET_MAX_LIFETIME_SECONDS = AppleTokenClient::MAX_LIFETIME
        APPLE_CLIENT_SECRET_DEFAULT_LIFETIME_SECONDS = AppleTokenClient::DEFAULT_LIFETIME

        def initialize(env: ENV, jwks: AppleJwks.new, now: -> { Time.now.to_i })
          @env = env
          @jwks = jwks
          @tokens = AppleTokenClient.new(env:, now:)
          @verifier = AppleIdTokenVerifier.new(jwks:, now:)
        end

        def server_name = SERVER_NAME
        def reset_jwks_cache = @jwks.reset_jwks_cache
        def get_apple_jwks(refresh_on_miss: false) = @jwks.get_apple_jwks(refresh_on_miss:)
        def jwk_to_pem(jwk) = @jwks.jwk_to_pem(jwk)
        def verify_id_token(id_token) = @verifier.verify_id_token(id_token, audience: @env['OAUTH_APPLE_CLIENT_ID'])
        alias get_user_info verify_id_token

        def create_apple_client_secret(**) = @tokens.create_client_secret(**)

        def get_authorization_url(state:, redirect_uri:, scope: DEFAULT_APPLE_SCOPE, nonce: nil, response_mode: nil)
          client_id = @tokens.require_env('OAUTH_APPLE_CLIENT_ID')
          raise Error, "getAuthorizationUrl requires a non-empty 'state'." if blank?(state)
          raise Error, "getAuthorizationUrl requires a non-empty 'redirectUri'." unless JwkRsa.present(redirect_uri)

          mode = response_mode || (scope.to_s.match?(/\b(name|email)\b/) ? 'form_post' : 'query')
          params = { client_id:, redirect_uri:, response_type: 'code id_token', response_mode: mode, scope:, state: }
          params[:nonce] = nonce if JwkRsa.present(nonce)
          "#{APPLE_AUTHORIZATION_URL}?#{URI.encode_www_form(params)}"
        end

        def get_authorize_url(state:, redirect_uri: nil, code_challenge: nil, code_challenge_method: nil)
          client_id = JwkRsa.present(@env['OAUTH_APPLE_CLIENT_ID'])
          return nil unless client_id
          raise ArgumentError, 'OAuth state is required' if blank?(state)

          resolved = JwkRsa.present(redirect_uri) || JwkRsa.present(@env['APP_ORIGIN'])
          build_authorize_url(client_id, resolved, state, [code_challenge, code_challenge_method])
        end

        def exchange_code_for_tokens(code, redirect_uri = nil)
          redirect = JwkRsa.present(redirect_uri) || JwkRsa.present(@env['APP_ORIGIN']) || ''
          @tokens.request_tokens('exchangeCodeForTokens',
                                 { code:, grant_type: 'authorization_code', redirect_uri: redirect })
        end

        def refresh_access_token(refresh_token)
          @tokens.request_tokens('refreshAccessToken', { grant_type: 'refresh_token', refresh_token: })
        end

        def verify(code, _code_verifier = nil, redirect_uri = nil)
          tokens = exchange_code_for_tokens(code, redirect_uri)
          claims = verify_id_token(tokens[:id_token])
          build_profile(claims)
        rescue StandardError => e
          return nil if @tokens.invalid_grant_error?(e)

          raise JwkRsa.sanitize_error(e, [code]), cause: nil
        end

        private

        def blank?(value) = !value.is_a?(String) || value.strip.empty?

        def build_authorize_url(client_id, redirect_uri, state, _pkce)
          params = { client_id:, redirect_uri:, response_type: 'code', response_mode: 'form_post',
                     scope: DEFAULT_APPLE_SCOPE, state: }.compact
          "#{APPLE_AUTHORIZATION_URL}?#{URI.encode_www_form(params)}"
        end

        def build_profile(claims)
          email = claims[:email].is_a?(String) ? claims[:email] : nil
          oauth_id = claims[:sub]
          handle = email && !email.empty? ? email : oauth_id
          verified = !email.nil? && [true, 'true'].include?(claims[:email_verified])
          { username: "#{handle}@#{SERVER_NAME}", email:, emailVerified: verified,
            oauthServer: SERVER_NAME, oauthId: oauth_id, oauthData: claims.dup }.compact
        end
      end
    end
  end
end
