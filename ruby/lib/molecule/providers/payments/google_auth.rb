# frozen_string_literal: true

require 'base64'
require 'json'
require 'openssl'
require 'uri'
require_relative '../../http'
require_relative '../../i18n'
require_relative '../../secrets'

module Molecule
  module Providers
    module Payments
      # Google Play OAuth2 JWT RS256 token exchange and Android Publisher v3 REST client.
      class GoogleAuth
        SCOPE = 'https://www.googleapis.com/auth/androidpublisher'
        DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token'
        API_BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications'
        SKEW_SECONDS = 60

        def initialize
          @cached_key = nil
          @token_cache = nil
          @mutex = Mutex.new
        end

        def service_key_object
          raw = ENV.fetch('GOOGLE_API_SERVICE_KEY_OBJECT', nil)
          missing_secret('GOOGLE_API_SERVICE_KEY_OBJECT') if raw.to_s.empty?
          return @cached_key[:parsed] if @cached_key && @cached_key[:raw] == raw

          parsed = parse_service_key(raw)
          @cached_key = { raw:, parsed: }
          parsed
        end

        def require_package_name
          name = ENV.fetch('GOOGLE_PLAY_PACKAGE_NAME', nil)
          missing_secret('GOOGLE_PLAY_PACKAGE_NAME') if name.to_s.empty?
          name
        end

        def access_token
          key = service_key_object
          cache_key = "#{key[:client_email]}:#{token_uri(key)}"
          @mutex.synchronize do
            return @token_cache[:token] if valid_cached_token?(cache_key)

            exchange_token(key, cache_key)
          end
        end

        def build_jwt(key, now: Time.now.to_i)
          header = b64url(JSON.generate(alg: 'RS256', typ: 'JWT'))
          claims = b64url(JSON.generate(iss: key[:client_email], scope: SCOPE, aud: token_uri(key),
                                        iat: now, exp: now + 3600))
          signing_input = "#{header}.#{claims}"
          pkey = OpenSSL::PKey::RSA.new(key[:private_key].to_s.gsub('\\n', "\n"))
          sig = b64url(pkey.sign(OpenSSL::Digest.new('SHA256'), signing_input))
          "#{signing_input}.#{sig}"
        end

        def request(method, path, body: nil)
          service_key_object
          url = "#{API_BASE}/#{URI.encode_uri_component(require_package_name)}#{path}"
          headers = { 'Authorization' => "Bearer #{access_token}", 'Accept' => 'application/json' }
          response = Molecule::HTTP.request(url, method:, headers:, body:)
          response[:data]
        end

        private

        def missing_secret(key)
          Secrets.register_package('@molecule/api-payments-google')
          raise Secrets.config_not_configured_error(key, 'payments')
        end

        def parse_service_key(raw)
          JSON.parse(raw, symbolize_names: true)
        rescue JSON::ParserError
          prefix = Molecule::I18n.t('payments.google.error.parseServiceKey',
                                    default: 'Error parsing Google API service key object:')
          raise "#{prefix} GOOGLE_API_SERVICE_KEY_OBJECT is set but is not valid JSON."
        end

        def token_uri(key) = key[:token_uri] || DEFAULT_TOKEN_URI

        def valid_cached_token?(cache_key)
          @token_cache && @token_cache[:key] == cache_key && Time.now.to_f < @token_cache[:expires_at] - SKEW_SECONDS
        end

        def exchange_token(key, cache_key)
          body = URI.encode_www_form(grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                                     assertion: build_jwt(key))
          headers = { 'Content-Type' => 'application/x-www-form-urlencoded' }
          data = Molecule::HTTP.post(token_uri(key), body, headers:).fetch(:data)
          token = data[:access_token] || raise('Google OAuth2 token response missing access_token')
          @token_cache = { key: cache_key, token:, expires_at: Time.now.to_f + (data[:expires_in] || 3600) }
          token
        end

        def b64url(value) = Base64.urlsafe_encode64(value, padding: false)
      end
    end
  end
end
