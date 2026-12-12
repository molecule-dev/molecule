# frozen_string_literal: true

require 'base64'
require 'json'
require 'openssl'

module Molecule
  module Providers
    module Push
      # Error raised when an FCM HTTP v1 delivery fails (410 normalized for UNREGISTERED).
      class FcmPushError < StandardError
        attr_reader :status_code, :fcm_error_code, :body

        def initialize(message, status_code, body, fcm_error_code = nil)
          @status_code = status_code
          @body = body
          @fcm_error_code = fcm_error_code
          super(message)
        end
      end

      # Service-account credential resolution and RS256 OAuth2 JWT minting for FCM.
      module FcmCredentials
        DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token'
        DEFAULT_BASE_URL = 'https://fcm.googleapis.com'
        FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging'

        def resolve_credentials(config = nil)
          cfg = config || {}
          parsed = parse_service_account(cfg[:serviceAccountJson] || ENV.fetch('FCM_SERVICE_ACCOUNT_JSON', nil))
          core = { projectId: cred_val(cfg, parsed, :projectId, :project_id, 'FCM_PROJECT_ID'),
                   clientEmail: cred_val(cfg, parsed, :clientEmail, :client_email, 'FCM_CLIENT_EMAIL'),
                   privateKey: cred_val(cfg, parsed, :privateKey, :private_key, 'FCM_PRIVATE_KEY') }
          return nil if core.values.any? { |val| val.to_s.empty? }

          finalize_credentials(core, cfg, parsed)
        end

        def cred_val(cfg, parsed, cfg_key, json_key, env_key)
          cfg[cfg_key] || parsed[json_key] || ENV.fetch(env_key, nil)
        end

        def finalize_credentials(core, cfg, parsed)
          base_url = (cfg[:endpointBaseUrl] || DEFAULT_BASE_URL).sub(%r{/+\z}, '')
          core.merge(privateKey: core[:privateKey].gsub('\\n', "\n"),
                     tokenUri: cfg[:tokenUri] || parsed[:token_uri] || DEFAULT_TOKEN_URI,
                     endpointBaseUrl: base_url)
        end

        def parse_service_account(raw_json)
          return {} if raw_json.to_s.strip.empty?

          JSON.parse(raw_json, symbolize_names: true)
        rescue JSON::ParserError => e
          raise "Invalid FCM_SERVICE_ACCOUNT_JSON: #{e.message}"
        end

        def build_service_account_jwt(creds, now_sec: Time.now.to_i)
          header = b64url(JSON.generate(alg: 'RS256', typ: 'JWT'))
          claims = b64url(JSON.generate(iss: creds[:clientEmail], sub: creds[:clientEmail], scope: FCM_SCOPE,
                                        aud: creds[:tokenUri], iat: now_sec, exp: now_sec + 3600))
          unsigned = "#{header}.#{claims}"
          pkey = OpenSSL::PKey::RSA.new(creds[:privateKey])
          "#{unsigned}.#{b64url(pkey.sign(OpenSSL::Digest.new('SHA256'), unsigned))}"
        end

        def b64url(value) = Base64.urlsafe_encode64(value, padding: false)
      end

      # FCM HTTP v1 message builder and error normalizer.
      module FcmMessage
        extend FcmCredentials

        module_function

        def build_fcm_message(token, payload, options = nil, now_sec: Time.now.to_i)
          opts = payload[:options] || {}
          msg = { token: }
          msg[:notification] = notification_block(payload, opts) unless opts[:silent]
          data = stringify_data(opts[:data])
          msg[:data] = data if data
          android = android_block(opts, options)
          msg[:android] = android unless android.empty?
          apns = apns_block(opts, options, now_sec)
          msg[:apns] = apns unless apns.empty?
          { message: msg }
        end

        def notification_block(payload, opts)
          { title: payload[:title], body: opts[:body], image: opts[:image] }.compact
        end

        def stringify_data(data)
          return nil unless data.is_a?(Hash) && !data.empty?

          result = data.each_with_object({}) do |(key, value), acc|
            next if value.nil?

            acc[key.to_sym] = value.is_a?(String) ? value : JSON.generate(value)
          end
          result unless result.empty?
        end

        def android_block(opts, options)
          opts_h = options || {}
          notif = { tag: opts[:tag], icon: opts[:icon] }.compact
          { priority: opts_h.key?(:urgency) ? android_priority(opts_h[:urgency]) : nil,
            ttl: opts_h[:ttl] ? "#{[0, opts_h[:ttl].floor].max}s" : nil,
            collapse_key: opts_h[:topic], notification: notif.empty? ? nil : notif }.compact
        end

        def android_priority(urgency) = urgency == 'high' ? 'high' : 'normal'

        def apns_block(opts, options, now_sec)
          headers = apns_headers(opts, options || {}, now_sec)
          aps = apns_aps(opts)
          { headers: headers.empty? ? nil : headers, payload: aps.empty? ? nil : { aps: } }.compact
        end

        def apns_headers(opts, options, now_sec)
          headers = apns_priority_headers(opts, options)
          ttl = options[:ttl]
          headers[:'apns-expiration'] = (now_sec + [0, ttl.floor].max).to_s unless ttl.nil?
          headers[:'apns-collapse-id'] = options[:topic] unless options[:topic].nil?
          headers
        end

        def apns_priority_headers(opts, options)
          return { 'apns-push-type': 'background', 'apns-priority': '5' } if opts[:silent]
          return {} if options[:urgency].nil?

          { 'apns-priority': options[:urgency] == 'high' ? '10' : '5' }
        end

        def apns_aps(opts)
          aps = {}
          aps[:'content-available'] = 1 if opts[:silent]
          aps[:badge] = opts[:badge].to_i if opts[:badge].is_a?(String) && /\A\d+\z/.match?(opts[:badge])
          aps
        end

        def parse_fcm_error(body)
          parsed = JSON.parse(body.to_s, symbolize_names: true)
          err = parsed[:error] || {}
          code = err[:details]&.find { |item| item[:errorCode].is_a?(String) }&.dig(:errorCode)
          { code:, status: err[:status], message: err[:message] }
        rescue JSON::ParserError
          {}
        end

        def build_push_error(http_status, body)
          parsed = parse_fcm_error(body)
          code = gone_fcm_error?(http_status, parsed) ? 410 : http_status
          FcmPushError.new(format_fcm_error(http_status, parsed), code, body, parsed[:code] || parsed[:status])
        end

        def gone_fcm_error?(http_status, parsed)
          parsed[:code] == 'UNREGISTERED' || parsed[:status] == 'NOT_FOUND' || [404, 410].include?(http_status)
        end

        def format_fcm_error(http_status, parsed)
          return "FCM send failed with status #{http_status}" unless parsed[:message]

          "FCM send failed (#{parsed[:code] || http_status}): #{parsed[:message]}"
        end
      end
    end
  end
end
