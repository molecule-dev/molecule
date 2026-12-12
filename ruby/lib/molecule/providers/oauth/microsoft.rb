# frozen_string_literal: true

require 'uri'
require_relative '../../analytics'
require_relative '../../http'
require_relative 'microsoft_jwks'

module Molecule
  module Providers
    module OAuth
      # Typed HTTP 400 invalid_grant rejection raised by Microsoft exchange_code_for_tokens.
      class MicrosoftOAuthCodeRejectedError < Error; end

      # Internal response-validation marker for Microsoft OAuth telemetry classification.
      class InvalidMicrosoftOAuthResponse < Error; end

      # Response normalization and endpoint helpers for Microsoft Identity Platform.
      module MicrosoftHelpers
        DEFAULT_SCOPE = 'openid email profile User.Read'
        GRAPH_ME_URL = 'https://graph.microsoft.com/v1.0/me'
        TOKEN_HEADERS = { 'accept' => 'application/json', 'content-type' => 'application/x-www-form-urlencoded' }.freeze
        HTTP_OPTIONS = { redirect: 'error', timeout: 15_000 }.freeze

        module_function

        def token_endpoint(tenant_id)
          "https://login.microsoftonline.com/#{URI.encode_uri_component(tenant_id)}/oauth2/v2.0/token"
        end

        def authorize_endpoint(tenant_id)
          "https://login.microsoftonline.com/#{URI.encode_uri_component(tenant_id)}/oauth2/v2.0/authorize"
        end

        def authorize_params(cfg, state, redirect_uri, code_challenge, code_challenge_method)
          params = { client_id: cfg[:clientId], response_type: 'code', redirect_uri: JwkRsa.present(redirect_uri),
                     response_mode: 'query', scope: cfg[:defaultScope], state: }.compact
          return params unless JwkRsa.present(code_challenge)

          params.merge(code_challenge:, code_challenge_method: code_challenge_method || 'S256')
        end

        def normalize_token_response(data)
          token = data[:access_token] if data.is_a?(Hash)
          unless token.is_a?(String) && /\A[!-~]+\z/.match?(token)
            raise InvalidMicrosoftOAuthResponse, 'Microsoft OAuth token response missing access_token'
          end

          build_token_set(data, token)
        end

        def build_token_set(data, token)
          { accessToken: token, idToken: str_or_nil(data[:id_token]), refreshToken: str_or_nil(data[:refresh_token]),
            tokenType: JwkRsa.present(data[:token_type]) || 'Bearer',
            expiresIn: JwkRsa.finite_number?(data[:expires_in]) ? data[:expires_in] : nil,
            scope: str_or_nil(data[:scope]) }.compact
        end

        def normalize_graph_me(data)
          id = data[:id] if data.is_a?(Hash)
          unless id.is_a?(String) && !id.strip.empty?
            raise InvalidMicrosoftOAuthResponse, 'Microsoft profile has no valid user ID'
          end

          email = JwkRsa.present(data[:mail]) || JwkRsa.present(data[:userPrincipalName])
          { id:, email:, name: graph_display_name(data) }.compact
        end

        def graph_display_name(data)
          return data[:displayName] if JwkRsa.present(data[:displayName])

          joined = [data[:givenName], data[:surname]].grep(String).join(' ').strip
          joined.empty? ? nil : joined
        end

        def build_verify_profile(user_info, server_name)
          handle = JwkRsa.present(user_info[:email]) || user_info[:id]
          { username: "#{handle}@#{server_name}", name: user_info[:name], email: user_info[:email],
            emailVerified: false, oauthServer: server_name, oauthId: user_info[:id],
            oauthData: user_info.dup }.compact
        end

        def invalid_grant?(error)
          response = error.response if error.respond_to?(:response)
          response.is_a?(Hash) && response[:status] == 400 && response[:data].is_a?(Hash) &&
            response[:data][:error] == 'invalid_grant'
        end

        def report_failure(operation, error)
          name = if operation != 'getUserInfo' && invalid_grant?(error)
                   'OAuthGrantRejected'
                 elsif error.is_a?(InvalidMicrosoftOAuthResponse)
                   'OAuthResponseError'
                 else
                   'OAuthTransportError'
                 end
          Molecule::Analytics.track_bond_failure(bond: 'oauth-microsoft', operation:,
                                                 error: { name:, message: 'Microsoft OAuth request failed' })
        end

        def str_or_nil(value) = value.is_a?(String) ? value : nil
      end

      # Microsoft Identity Platform (Entra ID / Azure AD) OAuth 2.0 + OIDC provider.
      class Microsoft
        SERVER_NAME = 'microsoft'
        DEFAULT_SCOPE = MicrosoftHelpers::DEFAULT_SCOPE
        GRAPH_ME_URL = MicrosoftHelpers::GRAPH_ME_URL

        def initialize(env: ENV, jwks: MicrosoftJwks.new, **overrides)
          @env = env
          @jwks = jwks
          @overrides = overrides
        end

        def server_name = SERVER_NAME
        def clear_jwks_cache = @jwks.clear_jwks_cache
        def jwks_url_for(tenant_id) = @jwks.jwks_url_for(tenant_id)
        def allowed_issuers(tenant_id, token_tid = nil) = @jwks.allowed_issuers(tenant_id, token_tid)

        def resolve_config
          { tenantId: pick(:tenantId, 'OAUTH_MICROSOFT_TENANT_ID', 'common'),
            clientId: pick(:clientId, 'OAUTH_MICROSOFT_CLIENT_ID', ''),
            clientSecret: pick(:clientSecret, 'OAUTH_MICROSOFT_CLIENT_SECRET', ''),
            defaultScope: JwkRsa.present(@overrides[:defaultScope]) || DEFAULT_SCOPE }
        end

        def get_authorization_url(state:, redirect_uri:, scope: nil)
          raise ArgumentError, 'OAuth state is required' if blank?(state)

          cfg = resolve_config
          params = { client_id: cfg[:clientId], response_type: 'code', redirect_uri:,
                     response_mode: 'query', scope: JwkRsa.present(scope) || cfg[:defaultScope], state: }
          "#{MicrosoftHelpers.authorize_endpoint(cfg[:tenantId])}?#{URI.encode_www_form(params)}"
        end

        def get_authorize_url(state:, redirect_uri: nil, code_challenge: nil, code_challenge_method: nil)
          cfg = resolve_config
          return nil if cfg[:clientId].empty?
          raise ArgumentError, 'OAuth state is required' if blank?(state)

          params = MicrosoftHelpers.authorize_params(cfg, state, redirect_uri, code_challenge, code_challenge_method)
          "#{MicrosoftHelpers.authorize_endpoint(cfg[:tenantId])}?#{URI.encode_www_form(params)}"
        end

        def exchange_code_for_tokens(code, redirect_uri, code_verifier = nil)
          cfg = resolve_config
          body = JwkRsa.form_encode_present(client_id: cfg[:clientId], client_secret: cfg[:clientSecret], code:,
                                            code_verifier:, grant_type: 'authorization_code', redirect_uri:)
          post_tokens(cfg, body, 'exchangeCodeForTokens', [cfg[:clientSecret], code, code_verifier])
        end

        def get_user_info(access_token)
          cfg = resolve_config
          validate_access_token(access_token)
          headers = { 'accept' => 'application/json', 'authorization' => "Bearer #{access_token}" }
          data = Molecule::HTTP.get(GRAPH_ME_URL, **MicrosoftHelpers::HTTP_OPTIONS, headers:).fetch(:data)
          MicrosoftHelpers.normalize_graph_me(data)
        rescue StandardError => e
          MicrosoftHelpers.report_failure('getUserInfo', e)
          raise JwkRsa.sanitize_error(e, [cfg[:clientSecret], access_token]), cause: nil
        end

        def refresh_access_token(refresh_token)
          cfg = resolve_config
          body = JwkRsa.form_encode_present(client_id: cfg[:clientId], client_secret: cfg[:clientSecret],
                                            grant_type: 'refresh_token', refresh_token:)
          post_tokens(cfg, body, 'refreshAccessToken', [cfg[:clientSecret], refresh_token])
        end

        def verify_id_token(id_token)
          cfg = resolve_config
          @jwks.verify_microsoft_id_token(id_token, tenant_id: cfg[:tenantId], audience: cfg[:clientId])
        rescue StandardError => e
          raise JwkRsa.sanitize_error(e, [cfg[:clientSecret], id_token]), cause: nil
        end

        def verify(code, code_verifier = nil, redirect_uri = nil)
          effective_redirect = JwkRsa.present(redirect_uri) || JwkRsa.present(@env['APP_ORIGIN']) || ''
          token_set = exchange_code_for_tokens(code, effective_redirect, code_verifier)
          MicrosoftHelpers.build_verify_profile(get_user_info(token_set[:accessToken]), SERVER_NAME)
        rescue MicrosoftOAuthCodeRejectedError
          nil
        end

        private

        def pick(key, env_name, default) = JwkRsa.present(@overrides[key]) || JwkRsa.present(@env[env_name]) || default
        def blank?(value) = !value.is_a?(String) || value.strip.empty?

        def validate_access_token(token)
          return if token.is_a?(String) && /\A[!-~]+\z/.match?(token)

          raise InvalidMicrosoftOAuthResponse, 'Microsoft Graph access token has an invalid format'
        end

        def post_tokens(cfg, body, operation, secrets)
          url = MicrosoftHelpers.token_endpoint(cfg[:tenantId])
          opts = MicrosoftHelpers::HTTP_OPTIONS.merge(headers: MicrosoftHelpers::TOKEN_HEADERS)
          data = Molecule::HTTP.post(url, body, **opts).fetch(:data)
          MicrosoftHelpers.normalize_token_response(data)
        rescue StandardError => e
          handle_token_error(operation, e, secrets)
        end

        def handle_token_error(operation, error, secrets)
          safe = JwkRsa.sanitize_error(error, secrets)
          MicrosoftHelpers.report_failure(operation, error)
          if operation == 'exchangeCodeForTokens' && MicrosoftHelpers.invalid_grant?(error)
            raise MicrosoftOAuthCodeRejectedError, safe.message, cause: nil
          end

          raise safe, cause: nil
        end
      end
    end
  end
end
