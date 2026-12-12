# frozen_string_literal: true

require 'base64'
require 'json'
require 'openssl'
require 'uri'
require_relative '../../secrets'
require_relative 'support'

module Molecule
  module Providers
    module ModelHosting
      # Google Cloud Run Admin API v2 transport and service-account JWT exchange.
      module CloudRunApi
        CLOUD_RUN_API = 'https://run.googleapis.com'
        GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
        CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'
        SEGMENT = /\A[a-zA-Z0-9._-]+\z/
        ERROR_CODE = /\A[A-Z_]{1,60}\z/
        JWT_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer'

        # Cloud Run API error carrying HTTP status and Google error status code.
        class CloudRunApiError < StandardError
          attr_reader :status, :code

          def initialize(message, status, code = nil)
            super(message)
            @status = status
            @code = code
          end
        end

        module_function

        def b64url(input) = Base64.urlsafe_encode64(input, padding: false)

        def parse_service_account_key(raw)
          if raw.nil? || raw.empty?
            raise Molecule::Secrets.config_not_configured_error('GOOGLE_SERVICE_ACCOUNT_JSON',
                                                                'Cloud Run model hosting')
          end

          extract_key_fields(parse_key_json(raw))
        end

        def parse_key_json(raw)
          JSON.parse(raw)
        rescue JSON::ParserError
          raise 'GOOGLE_SERVICE_ACCOUNT_JSON must contain the JSON key file contents'
        end

        def extract_key_fields(parsed)
          email, key = parsed.is_a?(Hash) ? parsed.values_at('client_email', 'private_key') : []
          unless present_string?(email) && present_string?(key)
            raise 'GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email or private_key'
          end

          kid = parsed['private_key_id']
          result = { client_email: email, private_key: key }
          result[:private_key_id] = kid if present_string?(kid)
          result
        end

        def present_string?(value) = value.is_a?(String) && !value.empty?

        def sign_service_account_jwt(key, claims, token_url, now = Time.now.to_i)
          header = { alg: 'RS256', typ: 'JWT', kid: key[:private_key_id] }.compact
          payload = { iss: key[:client_email], aud: token_url, iat: now, exp: now + 3600 }.merge(claims)
          unsigned = "#{b64url(JSON.generate(header))}.#{b64url(JSON.generate(payload))}"
          "#{unsigned}.#{b64url(sign_rs256(key[:private_key], unsigned))}"
        end

        def sign_rs256(private_key, data)
          OpenSSL::PKey.read(private_key).sign(OpenSSL::Digest.new('SHA256'), data)
        rescue OpenSSL::OpenSSLError, ArgumentError
          raise 'Cloud Run service account signing failed'
        end
      end

      # Caches Google OAuth access and ID tokens until one minute before expiry.
      class GoogleTokenSource
        def initialize(key_proc, token_url)
          @key_proc = key_proc
          @token_url = token_url
          @cache = {}
          @lock = Mutex.new
        end

        def access_token
          fetch_token("scope:#{CloudRunApi::CLOUD_PLATFORM_SCOPE}",
                      { scope: CloudRunApi::CLOUD_PLATFORM_SCOPE }, :access_token)
        end

        def id_token(audience)
          fetch_token("aud:#{audience}", { target_audience: audience }, :id_token)
        end

        private

        def fetch_token(cache_key, claims, field)
          @lock.synchronize do
            hit = @cache[cache_key]
            return hit[:token] if hit && hit[:expires_at] > Support.now_ms + 60_000

            exchange_token(cache_key, claims, field)
          end
        end

        def exchange_token(cache_key, claims, field)
          assertion = CloudRunApi.sign_service_account_jwt(@key_proc.call, claims, @token_url)
          body = URI.encode_www_form(grant_type: CloudRunApi::JWT_GRANT, assertion:)
          res = Support.raw_request('POST', @token_url,
                                    headers: { 'content-type' => 'application/x-www-form-urlencoded' },
                                    body:, timeout: 20_000)
          store_token(cache_key, res, Support.parse_json_object(res[:body]), field)
        end

        def store_token(cache_key, res, data, field)
          token = data[field]
          unless res[:ok] && token.is_a?(String) && !token.empty?
            raise CloudRunApi::CloudRunApiError.new("Google token exchange failed (#{res[:status]})", res[:status])
          end

          ttl = data[:expires_in].is_a?(Numeric) ? data[:expires_in] * 1000 : 3_300_000
          @cache[cache_key] = { token:, expires_at: Support.now_ms + ttl }
          token
        end
      end

      # Thin Cloud Run Admin API v2 client.
      class CloudRunClient
        def initialize(tokens, api_base_url)
          @tokens = tokens
          @api_base_url = api_base_url.sub(%r{/+\z}, '')
        end

        def get_service(name) = call('GET', name)

        def list_services(parent)
          out = []
          seen = Set.new
          token = ''
          loop do
            page = call('GET', "#{parent}/services", nil, token.empty? ? nil : { pageToken: token })
            out.concat(Array(page&.dig(:services)))
            token = next_page_token(page, seen)
            break if token.empty?
          end
          out
        end

        def create_service(parent, service_id, service)
          call('POST', "#{parent}/services", service, { serviceId: service_id })
          nil
        end

        def update_service(name, service)
          call('PATCH', name, service)
          nil
        end

        def delete_service(name)
          call('DELETE', name)
          nil
        end

        private

        def next_page_token(page, seen)
          token = page&.dig(:nextPageToken)
          return '' if token.nil? || token == ''
          unless token.is_a?(String) && !seen.include?(token)
            raise CloudRunApi::CloudRunApiError.new('Cloud Run service pagination returned an invalid continuation',
                                                    502)
          end

          seen.add(token)
          token
        end

        def call(method, path, body = nil, params = nil)
          validate_path(path)
          url = "#{@api_base_url}/v2/#{path}#{"?#{URI.encode_www_form(params)}" if params}"
          res = Support.raw_request(method, url, headers: request_headers,
                                                 body: body.nil? ? nil : JSON.generate(body), timeout: 20_000)
          handle_response(method, res)
        end

        def request_headers
          { 'authorization' => "Bearer #{@tokens.access_token}", 'content-type' => 'application/json' }
        end

        def validate_path(path)
          ok = path.split('/', -1).all? { |seg| CloudRunApi::SEGMENT.match?(seg) && seg != '.' && seg != '..' }
          raise 'Invalid Cloud Run resource path' unless ok
        end

        def handle_response(method, res)
          return nil if res[:status] == 404

          json = Support.parse_json_object(res[:body])
          return json if res[:ok]

          err = json.dig(:error, :status)
          code = err.is_a?(String) && CloudRunApi::ERROR_CODE.match?(err) ? err : nil
          raise CloudRunApi::CloudRunApiError.new("Cloud Run #{method} failed (#{res[:status]})", res[:status], code)
        end
      end
    end
  end
end
