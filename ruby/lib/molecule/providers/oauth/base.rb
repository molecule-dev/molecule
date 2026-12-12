# frozen_string_literal: true

require_relative '../../http'
require_relative '../../analytics'

module Molecule
  module Providers
    module OAuth
      # Errors cross the provider boundary without request bodies or raw upstream exceptions.
      class Error < StandardError
        attr_reader :status

        def initialize(message, status = nil)
          @status = status
          super(message)
        end
      end

      # Construct the authorization endpoint without sending client credentials to the browser.
      module Authorization
        def get_authorize_url(state:, redirect_uri: nil, code_challenge: nil, code_challenge_method: nil)
          return unless setting('CLIENT_ID')
          raise ArgumentError, 'OAuth state is required' unless state.is_a?(String) && !state.strip.empty?

          url = authorization_uri
          params = parameters(state, redirect_uri)
          if supports_pkce? && present(code_challenge)
            params[:code_challenge] = code_challenge
            params[:code_challenge_method] = code_challenge_method || 'S256'
          end
          update_query(url, params)
        end

        private

        def authorization_uri
          url = URI(endpoint('AUTHORIZE_URL'))
          raise ArgumentError, 'OAuth authorize endpoint requires HTTP or HTTPS' unless url.is_a?(URI::HTTP) && url.host
          raise ArgumentError, credentials_error if url.userinfo

          url
        rescue URI::InvalidURIError
          raise ArgumentError, 'OAuth authorize endpoint requires HTTP or HTTPS'
        end

        def supports_pkce? = true
        def credentials_error = 'OAuth authorize endpoint requires HTTP or HTTPS'

        def update_query(url, params)
          pairs = URI.decode_www_form(url.query.to_s)
          params.each do |key, value|
            key = key.to_s
            index = pairs.index { |name, _| name == key } || pairs.size
            pairs.reject! { |name, _| name == key }
            pairs.insert(index, [key, value])
          end
          url.query = URI.encode_www_form(pairs)
          url.to_s
        end

        def parameters(state, redirect)
          first = { client_id: setting('CLIENT_ID'), redirect_uri: present(redirect) }.compact
          first.merge(authorization_fields(state))
        end
      end

      # One exchange instance per request. Concurrent requests never share tokens or verifier state.
      class Exchange
        def initialize(provider)
          @provider = provider
          @operation = 'exchangeCodeForTokens'
          @failure = 'OAuthTransportError'
        end

        def verify(code, verifier, redirect)
          @secrets = [code, verifier, *@provider.sensitive]
          token = exchange(code, verifier, redirect)
          return unless token

          profile(token)
        rescue StandardError => e
          handle_error(e)
        end

        private

        def profile(token)
          @secrets << token
          @operation = 'getUserInfo'
          @failure = 'OAuthTransportError'
          data = @provider.user_info(token)
          @failure = 'OAuthResponseError'
          @provider.profile(data, token)
        end

        def exchange(code, verifier, redirect)
          @failure = 'OAuthConfigurationError'
          @provider.validate_configuration
          @failure = 'OAuthTransportError'
          data = @provider.request_token(code, verifier, redirect)
          @failure = 'OAuthResponseError'
          token = @provider.access_token(data)
          return missing(data[:error]) if !token || token == ''
          raise Error, 'Invalid OAuth access token' unless token.is_a?(String) && /\A[!-~]+\z/.match?(token)

          token
        end

        def missing(code)
          @provider.report(@operation, @provider.rejected_code?(code) ? 'OAuthGrantRejected' : 'OAuthResponseError')
          nil
        end

        def handle_error(error)
          response = error.response if error.respond_to?(:response)
          if rejected?(response)
            @provider.report(@operation, 'OAuthGrantRejected')
            return nil
          end

          @provider.report(@operation, @failure)
          raise Error.new(sanitize(error.message), response&.dig(:status)), cause: nil
        end

        def rejected?(response)
          @operation == 'exchangeCodeForTokens' && @provider.rejection == 'invalid_grant' &&
            response&.dig(:status) == 400 && response[:data].is_a?(Hash) &&
            @provider.rejected_response?(response[:data])
        end

        def sanitize(message)
          raw = @secrets.grep(String).reject(&:empty?)
          values = raw.flat_map { |v| [v, URI.encode_www_form_component(v)] }.uniq.sort_by(&:size).reverse
          marker = values.any? { |v| '[REDACTED]'.include?(v) } ? '' : '[REDACTED]'
          values.reduce(message) { |text, value| text.gsub(value, marker) }
        end
      end

      # HTTP exchange policy shared by authorization-code providers.
      class Base
        include Authorization

        OPTIONS = { redirect: 'error', timeout: 15_000 }.freeze
        FORM = { 'accept' => 'application/json', 'content-type' => 'application/x-www-form-urlencoded' }.freeze

        attr_reader :server_name

        def initialize(env: ENV)
          @env = env
          @server_name = self.class::LABEL.downcase
        end

        def setting(key) = present(@env["OAUTH_#{server_name.upcase}_#{key}"])
        def endpoint(key) = setting(key) || self.class::URLS.fetch(key)
        def rejection = 'invalid_grant'
        def rejected_code?(value) = value == rejection
        def rejected_response?(data) = rejected_code?(data[:error])
        def sensitive = [setting('CLIENT_SECRET')]
        def token_headers = FORM.dup
        def access_token(data) = data[:access_token]
        def verify(code, verifier = nil, redirect = nil) = Exchange.new(self).verify(code, verifier, redirect)

        def validate_configuration
          return if setting('CLIENT_ID') && setting('CLIENT_SECRET')

          raise Error, missing_config
        end

        def missing_config = 'The OAuth client ID and secret are required'

        def token_params(code, verifier, redirect)
          { client_id: setting('CLIENT_ID'), client_secret: setting('CLIENT_SECRET'), code: code,
            code_verifier: verifier, grant_type: 'authorization_code',
            redirect_uri: present(redirect) || @env['APP_ORIGIN'] }
        end

        def request_token(code, verifier, redirect)
          params = token_params(code, verifier, redirect)
          body = URI.encode_www_form(params.select { |_, value| present(value) })
          Molecule::HTTP.post(endpoint('TOKEN_URL'), body, **OPTIONS, headers: token_headers).fetch(:data)
        end

        def user_info(token) = fetch('USER_URL', token)

        def fetch(key, token)
          headers = { 'accept' => 'application/json', 'authorization' => "Bearer #{token}" }
          Molecule::HTTP.get(endpoint(key), **OPTIONS, headers: headers).fetch(:data)
        end

        def report(operation, name)
          Molecule::Analytics.track_bond_failure(bond: "oauth-#{server_name}", operation: operation,
                                                 error: { name: name })
        end

        private

        def present(value)
          value if value.is_a?(String) && !value.empty?
        end

        def valid_id?(value)
          (value.is_a?(Integer) && value.between?(1, (2**53) - 1)) || (value.is_a?(String) && !value.strip.empty?)
        end

        def identity(data, handle)
          id = data[:id] if data.is_a?(Hash)
          raise Error, "#{self.class::LABEL} profile has no valid user ID" unless valid_id?(id)

          { username: "#{present(data[handle]) || id}@#{server_name}", oauthServer: server_name,
            oauthId: id.to_s, oauthData: data }
        end

        def details(data)
          { name: present(data[:name]), bio: present(data[:bio]), avatar: present(data[:avatar_url]) }.compact
        end
      end
    end
  end
end
