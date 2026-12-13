# frozen_string_literal: true

require 'json'
require 'openssl'
require_relative '../../analytics'
require_relative '../../http'
require_relative 'jwk_rsa'

module Molecule
  module Providers
    module OAuth
      # Cached JWKS fetcher for Apple's public signing keys.
      class AppleJwks
        APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys'
        JWKS_CACHE_TTL_MS = 3_600_000
        ROTATION_COOLDOWN_MS = 30_000
        HTTP_OPTIONS = { headers: { 'accept' => 'application/json' }, redirect: 'error', timeout: 15_000 }.freeze

        def initialize(now: -> { (Time.now.to_f * 1000).to_i })
          @now = now
          @cache = nil
          @next_rotation_check = 0
        end

        def reset_jwks_cache
          @cache = nil
          @next_rotation_check = 0
        end

        def get_apple_jwks(refresh_on_miss: false)
          now = @now.call
          return @cache[:keys_by_kid] if cached_valid?(now, refresh_on_miss)

          @next_rotation_check = now + ROTATION_COOLDOWN_MS if refresh_on_miss
          fetch_keys(now)
        rescue StandardError
          report_failure('Signing key request failed')
          raise SigningKeyRequestError, 'Signing key request failed'
        end

        def jwk_to_pem(jwk) = JwkRsa.jwk_to_pem(jwk)

        private

        def cached_valid?(now, refresh_on_miss)
          @cache && @cache[:expires_at] > now && (!refresh_on_miss || now < @next_rotation_check)
        end

        def fetch_keys(now)
          data = Molecule::HTTP.get(APPLE_JWKS_URL, **HTTP_OPTIONS).fetch(:data)
          keys = data.is_a?(Hash) ? data[:keys] : nil
          report_failure('Signing key response has no keys') unless keys.is_a?(Array) && !keys.empty?
          keys_by_kid = index_keys(keys)
          @cache = { expires_at: now + JWKS_CACHE_TTL_MS, keys_by_kid: }
          keys_by_kid
        end

        def index_keys(keys)
          return {} unless keys.is_a?(Array)

          keys.each_with_object({}) do |key, map|
            kid = JwkRsa.field(key, :kid) if key.is_a?(Hash)
            map[kid] = key if JwkRsa.present(kid)
          end
        end

        def report_failure(message)
          Molecule::Analytics.track_bond_failure(bond: 'oauth-apple', operation: 'getJwks',
                                                 error: RuntimeError.new(message))
        end
      end

      # Claim validation rules for Apple-issued ID tokens.
      module AppleClaimChecks
        APPLE_ID_TOKEN_ISSUER = 'https://appleid.apple.com'

        private

        def validate_payload(payload, audience)
          check_timestamps(payload, @now.call)
          check_issuer_and_audience(payload, audience)
          check_subject_and_times(payload)
          payload.transform_keys(&:to_sym)
        end

        def check_timestamps(payload, now)
          check_nbf(payload['nbf'], now) if payload.key?('nbf')
          return unless payload.key?('exp')

          exp = payload['exp']
          raise Error, 'invalid exp value' unless JwkRsa.finite_number?(exp)
          raise Error, 'jwt expired' if exp <= now
        end

        def check_nbf(nbf, now)
          raise Error, 'invalid nbf value' unless JwkRsa.finite_number?(nbf)
          raise Error, 'jwt not active' if nbf > now
        end

        def check_issuer_and_audience(payload, audience)
          raise Error, "jwt audience invalid. expected: #{audience}" unless Array(payload['aud']).include?(audience)
          return if payload['iss'] == APPLE_ID_TOKEN_ISSUER

          raise Error, "jwt issuer invalid. expected: #{APPLE_ID_TOKEN_ISSUER}"
        end

        def check_subject_and_times(payload)
          sub = payload['sub']
          raise Error, "Invalid Apple ID token: payload missing 'sub'." unless sub.is_a?(String) && !sub.strip.empty?
          return if JwkRsa.finite_number?(payload['exp']) && JwkRsa.finite_number?(payload['iat'])

          raise Error, 'Invalid Apple ID token: missing expiration or issuance time'
        end
      end

      # Verifies RS256 signatures and claims on Apple-issued ID tokens.
      class AppleIdTokenVerifier
        include AppleClaimChecks

        def initialize(jwks:, now: -> { Time.now.to_i })
          @jwks = jwks
          @now = now
        end

        def verify_id_token(id_token, audience:)
          verify_claims(id_token, audience)
        rescue StandardError => e
          report_validation_failure unless e.is_a?(SigningKeyRequestError)
          raise
        end

        private

        def verify_claims(id_token, audience)
          raise Error, 'verifyIdToken requires a non-empty idToken.' if id_token.to_s.empty?
          raise Error, 'OAUTH_APPLE_CLIENT_ID is not configured.' if audience.to_s.empty?

          segments = parse_segments(id_token)
          header = validate_header(segments.first)
          jwk = resolve_jwk(header['kid'])
          verify_signature(jwk, segments)
          validate_payload(decode_payload(segments[1]), audience)
        end

        def parse_segments(id_token)
          segments = id_token.split('.', -1)
          raise Error, 'Invalid Apple ID token: unable to decode header.' unless segments.length == 3

          segments
        end

        def validate_header(segment)
          header = JwkRsa.decode_jose_segment(segment)
          kid = header['kid']
          raise Error, "Invalid Apple ID token: missing 'kid' header." unless JwkRsa.present(kid)
          raise Error, "Invalid Apple ID token: unexpected alg '#{header['alg']}'." unless header['alg'] == 'RS256'

          header
        rescue Error => e
          raise e if e.message.start_with?('Invalid Apple ID token:')

          raise Error, 'Invalid Apple ID token: unable to decode header.'
        end

        def resolve_jwk(kid)
          jwk = @jwks.get_apple_jwks[kid] || @jwks.get_apple_jwks(refresh_on_miss: true)[kid]
          raise Error, 'Apple JWKS does not contain a key for kid in the token.' unless jwk
          raise Error, 'Invalid Apple signing key' unless JwkRsa.rsa_jwk?(jwk)

          jwk
        end

        def verify_signature(jwk, segments)
          key = OpenSSL::PKey.read(@jwks.jwk_to_pem(jwk))
          sig = JwkRsa.base64url_decode(segments[2])
          return if key.verify('SHA256', sig, "#{segments[0]}.#{segments[1]}")

          raise Error, 'invalid signature'
        rescue OpenSSL::PKey::PKeyError, ArgumentError
          raise Error, 'invalid signature'
        end

        def decode_payload(segment)
          JwkRsa.decode_jose_segment(segment)
        rescue Error
          raise Error, 'Invalid Apple ID token: unable to decode header.'
        end

        def report_validation_failure
          Molecule::Analytics.track_bond_failure(bond: 'oauth-apple', operation: 'verifyIdToken',
                                                 error: RuntimeError.new('ID token validation failed'))
        end
      end
    end
  end
end
