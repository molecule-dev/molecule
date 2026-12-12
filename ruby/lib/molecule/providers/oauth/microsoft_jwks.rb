# frozen_string_literal: true

require 'uri'
require_relative '../../analytics'
require_relative '../../http'
require_relative 'jwk_rsa'

module Molecule
  module Providers
    module OAuth
      # Claim and issuer validation helpers for Microsoft Entra ID tokens.
      module MicrosoftClaimChecks
        MULTI_TENANT_AUTHORITIES = %w[common organizations consumers].freeze
        PERSONAL_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad'
        TENANT_GUID = /\A[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\z/i

        def allowed_issuers(tenant_id, token_tid = nil)
          authority = tenant_id.downcase
          directory = resolve_directory(authority, tenant_id, token_tid)
          return [] unless directory

          ["https://login.microsoftonline.com/#{directory}/v2.0", "https://sts.windows.net/#{directory}/"]
        end

        private

        def resolve_directory(authority, tenant_id, token_tid)
          return tenant_id unless MULTI_TENANT_AUTHORITIES.include?(authority)
          return nil unless valid_tenant_guid?(token_tid)

          personal = token_tid.downcase == PERSONAL_TENANT
          return nil if tenant_mismatch?(authority, personal)

          token_tid
        end

        def valid_tenant_guid?(tid) = tid.is_a?(String) && TENANT_GUID.match?(tid)

        def tenant_mismatch?(authority, personal)
          (authority == 'organizations' && personal) || (authority == 'consumers' && !personal)
        end

        def validate_payload_claims(payload, key, config, now)
          check_required_claims(payload)
          check_time_claims(payload, now)
          check_audience_and_issuer(payload, config)
          check_key_issuer(payload, key, config[:tenant_id])
          build_verified_claims(payload)
        end

        def check_required_claims(payload)
          sub = payload['sub']
          valid = sub.is_a?(String) && !sub.strip.empty? &&
                  JwkRsa.present(payload['iss']) && JwkRsa.present(payload['aud']) &&
                  JwkRsa.finite_number?(payload['exp']) && JwkRsa.finite_number?(payload['iat'])
          raise Error, 'ID token missing required claims' unless valid
        end

        def check_time_claims(payload, now)
          raise Error, 'ID token expired' if payload['exp'] <= now
          return unless payload.key?('nbf') && !payload['nbf'].nil?

          nbf = payload['nbf']
          raise Error, 'ID token not yet active or invalid nbf' unless JwkRsa.finite_number?(nbf) && nbf <= now
        end

        def check_audience_and_issuer(payload, config)
          raise Error, 'ID token audience mismatch' unless payload['aud'] == config[:audience]

          tid = str_or_nil(payload['tid'])
          issuers = allowed_issuers(config[:tenant_id], tid)
          raise Error, 'ID token issuer mismatch' unless issuers.include?(payload['iss'])
          return if MULTI_TENANT_AUTHORITIES.include?(config[:tenant_id].downcase) || tid == config[:tenant_id]

          raise Error, 'ID token tenant mismatch'
        end

        def check_key_issuer(payload, key, tenant_id)
          key_issuer = JwkRsa.field(key, :issuer)
          return unless !key_issuer.nil? || MULTI_TENANT_AUTHORITIES.include?(tenant_id.downcase)

          tid = str_or_nil(payload['tid'])
          matched = JwkRsa.present(tid) && key_issuer.is_a?(String) &&
                    key_issuer.sub('{tenantid}', tid) == payload['iss']
          raise Error, 'ID token signing key issuer mismatch' unless matched
        end

        def build_verified_claims(payload)
          base = { sub: payload['sub'], iss: payload['iss'], aud: payload['aud'],
                   exp: payload['exp'], iat: payload['iat'], claims: payload.transform_keys(&:to_sym) }
          %w[email preferred_username name tid oid].each { |key| base[key.to_sym] = str_or_nil(payload[key]) }
          base.compact
        end

        def str_or_nil(value) = value.is_a?(String) ? value : nil
      end

      # JWKS cache and RS256 ID-token verifier for Microsoft Identity Platform.
      class MicrosoftJwks
        include MicrosoftClaimChecks

        ONE_HOUR_MS = 3_600_000
        MAX_CACHED_TENANTS = 256
        ROTATION_COOLDOWN_MS = 30_000
        HTTP_OPTIONS = { headers: { 'accept' => 'application/json' }, redirect: 'error', timeout: 15_000 }.freeze

        def initialize(now_ms: -> { (Time.now.to_f * 1000).to_i })
          @now_ms = now_ms
          @cache = {}
        end

        def clear_jwks_cache = @cache.clear

        def jwks_url_for(tenant_id)
          "https://login.microsoftonline.com/#{URI.encode_uri_component(tenant_id)}/discovery/v2.0/keys"
        end

        def get_jwks(tenant_id, force: false, refresh_on_miss: false, now: nil)
          ts = now ? now.call : @now_ms.call
          entry = cache_entry(jwks_url_for(tenant_id))
          return entry[:keys] if usable_cache?(entry, ts, force, refresh_on_miss)

          entry[:next_rotation_check] = ts + ROTATION_COOLDOWN_MS if refresh_on_miss
          entry[:keys] = fetch_keys(jwks_url_for(tenant_id))
          entry[:expires_at] = ts + ONE_HOUR_MS
          entry[:keys]
        end

        def verify_rs256_signature?(jwk, signing_input, signature)
          return false unless JwkRsa.rsa_jwk?(jwk)

          sig = JwkRsa.base64url_decode(signature)
          JwkRsa.public_key(jwk).verify('SHA256', sig, signing_input)
        end

        def verify_microsoft_id_token(id_token, tenant_id:, audience:, now: nil, refresh_on_miss: true)
          verify_claims(id_token, { tenant_id:, audience: }, now, refresh_on_miss)
        rescue StandardError => e
          report_failure('verifyIdToken', 'ID token validation failed') unless e.is_a?(SigningKeyRequestError)
          raise
        end

        private

        def cache_entry(url)
          return @cache[url] if @cache.key?(url)

          @cache.delete(@cache.keys.first) if @cache.size >= MAX_CACHED_TENANTS
          @cache[url] = { expires_at: 0, next_rotation_check: 0, keys: [] }
        end

        def usable_cache?(entry, timestamp, force, refresh_on_miss)
          !force && timestamp < entry[:expires_at] && (!refresh_on_miss || timestamp < entry[:next_rotation_check])
        end

        def fetch_keys(url)
          data = Molecule::HTTP.get(url, **HTTP_OPTIONS).fetch(:data)
          keys = data.is_a?(Hash) ? data[:keys] : nil
          return keys if keys.is_a?(Array) && !keys.empty?

          report_failure('getJwks', 'Empty signing key response')
          []
        rescue StandardError
          report_failure('getJwks', 'Signing key request failed')
          raise SigningKeyRequestError, 'Signing key request failed'
        end

        def verify_claims(id_token, config, now, refresh_on_miss)
          header_seg, payload_seg, sig_seg = split_segments(id_token)
          kid = validate_header(header_seg, sig_seg)
          key = resolve_key(config[:tenant_id], kid, refresh_on_miss)
          unless verify_rs256_signature?(key, "#{header_seg}.#{payload_seg}", sig_seg)
            raise Error, 'ID token signature verification failed'
          end

          ts = now ? now.call : (@now_ms.call / 1000)
          validate_payload_claims(JwkRsa.decode_jose_segment(payload_seg), key, config, ts)
        end

        def split_segments(id_token)
          segments = id_token.split('.', -1)
          raise Error, 'Invalid ID token: expected three segments' unless segments.length == 3
          raise Error, 'Invalid ID token: empty segment' if segments[0].empty? || segments[1].empty?

          segments
        end

        def validate_header(header_seg, sig_seg)
          header = JwkRsa.decode_jose_segment(header_seg)
          raise Error, "Unsupported alg: #{format_alg(header)}" unless header['alg'] == 'RS256'
          raise Error, 'Invalid ID token: empty signature' if sig_seg.empty?
          raise Error, 'Invalid ID token: missing kid' unless JwkRsa.present(header['kid'])

          header['kid']
        end

        def format_alg(header)
          return 'undefined' unless header.key?('alg')

          header['alg'].nil? ? 'null' : header['alg'].to_s
        end

        def resolve_key(tenant_id, kid, refresh_on_miss)
          key = find_key(get_jwks(tenant_id), kid)
          key ||= find_key(get_jwks(tenant_id, refresh_on_miss: true), kid) if refresh_on_miss
          raise Error, 'Unknown signing key' unless key

          key
        end

        def find_key(keys, kid)
          keys.find { |item| item.is_a?(Hash) && JwkRsa.field(item, :kid) == kid }
        end

        def report_failure(operation, message)
          Molecule::Analytics.track_bond_failure(bond: 'oauth-microsoft', operation:, error: RuntimeError.new(message))
        end
      end
    end
  end
end
