# frozen_string_literal: true

require 'base64'
require 'json'
require 'time'
require 'uri'
require_relative '../../http'

module Molecule
  module Providers
    module OAuth
      # URL, form encoding, and token-response parsing helpers for generic OAuth 2.0 clients.
      module ClientGenericHelpers
        DECIMAL = /\A\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*\z/
        MAX_DATE_MS = 8.64e15

        module_function

        def oauth_url(endpoint)
          uri = parse_uri(endpoint)
          unless uri.is_a?(URI::HTTP) && uri.host && !uri.userinfo
            raise 'The configured OAuth URL must use HTTP or HTTPS without user info.'
          end

          uri
        end

        def parse_uri(endpoint)
          raise 'The configured OAuth URL is invalid.' unless endpoint.is_a?(String) && !endpoint.empty?

          URI(endpoint)
        rescue URI::InvalidURIError
          raise 'The configured OAuth URL is invalid.'
        end

        def encode_form(params)
          params.map { |key, value| "#{Molecule::HTTP.encode(key)}=#{Molecule::HTTP.encode(value)}" }.join('&')
        end

        def update_query(uri, params)
          pairs = URI.decode_www_form(uri.query.to_s)
          params.each do |key, value|
            name = key.to_s
            index = pairs.index { |pair_key, _| pair_key == name } || pairs.size
            pairs.reject! { |pair_key, _| pair_key == name }
            pairs.insert(index, [name, value.to_s])
          end
          uri.query = URI.encode_www_form(pairs)
          uri.to_s
        end

        def authorization_params(config, opts)
          params = { client_id: config[:clientId], redirect_uri: config[:redirectUri], response_type: 'code' }
          if config[:scopes].is_a?(Array) && !config[:scopes].empty?
            params[:scope] = config[:scopes].join(config[:scopeDelimiter] || ' ')
          end
          params[:state] = opts[:state] if non_empty_str?(opts[:state])
          attach_pkce_and_extra(params, opts)
        end

        def attach_pkce_and_extra(params, opts)
          if non_empty_str?(opts[:codeChallenge])
            params[:code_challenge] = opts[:codeChallenge]
            params[:code_challenge_method] = opts[:codeChallengeMethod] || 'S256'
          end
          params.merge!(opts[:additionalParams]) if opts[:additionalParams].is_a?(Hash)
          params
        end

        def build_resource_request(tokens, opts, user_agent)
          headers = resource_headers(tokens, opts, user_agent)
          return [headers, nil] unless opts.key?(:body) && !opts[:body].nil?

          headers['Content-Type'] = opts[:contentType] || 'application/json'
          [headers, serialize_body(opts[:body])]
        end

        def resource_headers(tokens, opts, user_agent)
          headers = { 'Authorization' => "#{tokens[:tokenType]} #{tokens[:accessToken]}", 'User-Agent' => user_agent }
          opts[:headers]&.each { |key, value| headers[key.to_s] = value }
          headers
        end

        def serialize_body(body) = body.is_a?(String) ? body : JSON.generate(body)

        def header_value(headers, target)
          return '' unless headers.is_a?(Hash)

          _, value = headers.find { |key, _| key.to_s.downcase == target }
          value.to_s
        end

        def read_json(body, operation)
          JSON.parse(body.to_s, symbolize_names: true)
        rescue JSON::ParserError
          raise "OAuth #{operation} returned invalid JSON.", cause: nil
        end

        def non_empty_str?(value) = value.is_a?(String) && !value.empty?
      end

      # Token payload decoding and expiration validation for generic OAuth 2.0 responses.
      module ClientGenericTokenParser
        module_function

        def parse(response, now_ms)
          data = decode_body(response)
          raise 'OAuth token response reported an error.' unless data.is_a?(Hash) && !truthy_error?(data[:error])

          access = data[:access_token]
          raise 'OAuth token response is missing access_token.' unless ClientGenericHelpers.non_empty_str?(access)

          build_tokens(data, access, now_ms)
        end

        def decode_body(response)
          content_type = ClientGenericHelpers.header_value(response[:headers], 'content-type').downcase
          if content_type.include?('application/json')
            ClientGenericHelpers.read_json(response[:data], 'token exchange')
          else
            URI.decode_www_form(response[:data].to_s).to_h.transform_keys(&:to_sym)
          end
        end

        def truthy_error?(value) = ![nil, false, '', 0].include?(value)

        def build_tokens(data, access, now_ms)
          token_type = ClientGenericHelpers.non_empty_str?(data[:token_type]) ? data[:token_type] : 'Bearer'
          tokens = { accessToken: access, tokenType: token_type }
          tokens[:refreshToken] = data[:refresh_token] if ClientGenericHelpers.non_empty_str?(data[:refresh_token])
          apply_expiration(tokens, data[:expires_in], now_ms)
          tokens[:scope] = data[:scope] if ClientGenericHelpers.non_empty_str?(data[:scope])
          tokens
        end

        def apply_expiration(tokens, raw, now_ms)
          return unless (raw.is_a?(Numeric) || raw.is_a?(String)) && raw != ''

          seconds, expiry_ms = validated_expiration(raw, now_ms)
          tokens[:expiresIn] = (seconds % 1).zero? ? seconds.to_i : seconds
          tokens[:expiresAt] = Time.at(expiry_ms / 1000.0).utc.iso8601(3)
        end

        def validated_expiration(raw, now_ms)
          seconds = parse_seconds(raw)
          raise 'OAuth token response has invalid expiration.' unless seconds&.finite? && !seconds.negative?

          expiry_ms = now_ms + (seconds * 1000)
          raise 'OAuth token response has invalid expiration.' if expiry_ms.abs > ClientGenericHelpers::MAX_DATE_MS

          [seconds, expiry_ms]
        end

        def parse_seconds(raw)
          return raw if raw.is_a?(Numeric)
          return nil unless ClientGenericHelpers::DECIMAL.match?(raw)

          Float(raw.strip, exception: false)
        end
      end

      # Generic OAuth 2.0 client provider implementing @molecule/api-oauth-client-generic.
      class ClientGeneric
        DEFAULT_TIMEOUT = 10_000
        DEFAULT_USER_AGENT = 'molecule-oauth-client/1.0'
        AUTH_METHODS = %w[body header].freeze

        def initialize(now_ms: -> { (Time.now.to_f * 1000).to_i }, **config)
          @now_ms = now_ms
          @timeout = config[:timeout].nil? ? DEFAULT_TIMEOUT : config[:timeout]
          @user_agent = config[:userAgent].nil? ? DEFAULT_USER_AGENT : config[:userAgent]
          @client_auth_method = config[:clientAuthMethod].nil? ? 'body' : config[:clientAuthMethod]
          validate_config
        end

        def get_authorization_url(oauth_config, options = nil)
          uri = ClientGenericHelpers.oauth_url(oauth_config[:authorizationUrl])
          params = ClientGenericHelpers.authorization_params(oauth_config, options || {})
          ClientGenericHelpers.update_query(uri, params)
        end

        def get_token(oauth_config, code, options = nil)
          params = { grant_type: 'authorization_code', code:, redirect_uri: oauth_config[:redirectUri] }
          attach_body_auth(params, oauth_config)
          attach_exchange_options(params, options)
          response = perform_token_post('token request', oauth_config[:tokenUrl], oauth_config, params)
          ClientGenericTokenParser.parse(response, @now_ms.call)
        end

        def refresh_token(oauth_config, refresh_token_value)
          params = { grant_type: 'refresh_token', refresh_token: refresh_token_value }
          attach_body_auth(params, oauth_config)
          response = perform_token_post('refresh request', oauth_config[:tokenUrl], oauth_config, params)
          ClientGenericTokenParser.parse(response, @now_ms.call)
        end

        def request(tokens, url, options = nil)
          opts = options || {}
          headers, body = ClientGenericHelpers.build_resource_request(tokens, opts, @user_agent)
          response = perform_request('request', url, opts[:method] || 'GET', headers, body)
          content_type = ClientGenericHelpers.header_value(response[:headers], 'content-type').downcase
          return response[:data].to_s unless content_type.include?('application/json')

          ClientGenericHelpers.read_json(response[:data], 'resource request')
        end

        def revoke_token(oauth_config, token)
          url = oauth_config[:revocationUrl]
          raise 'Token revocation URL not configured for this provider.' if url.to_s.empty?

          params = { token: }
          attach_body_auth(params, oauth_config)
          perform_token_post('revocation', url, oauth_config, params)
          nil
        end

        private

        def validate_config
          unless @timeout.is_a?(Numeric) && @timeout.finite? && @timeout.positive?
            raise RangeError, 'OAuth timeout must be positive and finite'
          end
          return if AUTH_METHODS.include?(@client_auth_method)

          raise TypeError, 'OAuth client authentication must use body or header'
        end

        def attach_body_auth(params, oauth_config)
          return unless @client_auth_method == 'body'

          params[:client_id] = oauth_config[:clientId]
          params[:client_secret] = oauth_config[:clientSecret]
        end

        def attach_exchange_options(params, options)
          return unless options.is_a?(Hash)

          verifier = options[:codeVerifier]
          params[:code_verifier] = verifier if ClientGenericHelpers.non_empty_str?(verifier)
          params.merge!(options[:additionalParams]) if options[:additionalParams].is_a?(Hash)
        end

        def token_headers(oauth_config)
          headers = { 'Content-Type' => 'application/x-www-form-urlencoded', 'Accept' => 'application/json',
                      'User-Agent' => @user_agent }
          if @client_auth_method == 'header'
            creds = Base64.strict_encode64("#{oauth_config[:clientId]}:#{oauth_config[:clientSecret]}")
            headers['Authorization'] = "Basic #{creds}"
          end
          headers
        end

        def perform_token_post(operation, url, oauth_config, params)
          perform_request(operation, url, 'POST', token_headers(oauth_config), ClientGenericHelpers.encode_form(params))
        end

        def perform_request(operation, endpoint, method, headers, body)
          ClientGenericHelpers.oauth_url(endpoint)
          send_http(operation, endpoint, method, headers, body)
        end

        def send_http(operation, endpoint, method, headers, body)
          opts = { method:, headers:, redirect: 'manual', timeout: @timeout.ceil, responseType: 'text' }
          opts[:body] = body unless body.nil?
          Molecule::HTTP.request(endpoint, **opts)
        rescue Molecule::HTTP::Error => e
          raise "OAuth #{operation} failed (#{e.response[:status]}).", cause: nil if e.response

          raise "OAuth #{operation} failed (TimeoutError).", cause: nil
        rescue StandardError => e
          raise "OAuth #{operation} failed (#{e.class.name}).", cause: nil
        end
      end
    end
  end
end
