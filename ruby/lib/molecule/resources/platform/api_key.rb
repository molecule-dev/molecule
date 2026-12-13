# frozen_string_literal: true

require 'json'
require 'openssl'
require 'securerandom'
require 'time'
require_relative 'support'

module Molecule
  module Resources
    module Platform
      # Crypto, masking, scope, and schema metadata for @molecule/api-resource-api-key.
      module ApiKeyHelpers
        TABLE = 'api_keys'
        DEFAULT_PREFIX = 'sk_'
        PLAINTEXT_BYTES = 32
        MASKED_TAIL_LENGTH = 4
        CURRENT_HASH_VERSION = 1
        TIME_KEYS = %i[created_at expires_at last_used_at revoked_at].freeze
        FIELDS = %i[id user_id name hashed_token masked scopes last_used_at expires_at created_at revoked_at
                    version].freeze

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "api_keys" (
            "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            "created_at" TIMESTAMPTZ DEFAULT current_timestamp NOT NULL,
            "user_id" UUID NOT NULL,
            "name" TEXT NOT NULL,
            "hashed_token" TEXT UNIQUE NOT NULL,
            "masked" TEXT NOT NULL,
            "scopes" JSONB NOT NULL DEFAULT '[]',
            "last_used_at" TIMESTAMPTZ,
            "expires_at" TIMESTAMPTZ,
            "revoked_at" TIMESTAMPTZ,
            "version" INTEGER NOT NULL DEFAULT 1
          );
          CREATE INDEX IF NOT EXISTS "api_keys_userId_index" ON "api_keys" ("user_id");
          CREATE INDEX IF NOT EXISTS "api_keys_revokedAt_index" ON "api_keys" ("revoked_at");
          CREATE INDEX IF NOT EXISTS "api_keys_expiresAt_index" ON "api_keys" ("expires_at");
        SQL

        RESOURCE = {
          name: 'ApiKey',
          tableName: TABLE,
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' }, user_id: { type: 'string' }, name: { type: 'string' },
              hashed_token: { type: 'string' }, masked: { type: 'string' },
              scopes: { type: 'array', items: { type: 'string' } },
              last_used_at: { type: 'string', nullable: true }, expires_at: { type: 'string', nullable: true },
              created_at: { type: 'string' }, revoked_at: { type: 'string', nullable: true },
              version: { type: 'integer' }
            },
            required: %w[user_id name hashed_token masked scopes version]
          }
        }.freeze

        module_function

        def generate_plaintext_token(prefix = DEFAULT_PREFIX)
          "#{prefix}#{SecureRandom.urlsafe_base64(PLAINTEXT_BYTES, false)}"
        end

        def hash_plaintext_token(plaintext)
          OpenSSL::Digest::SHA256.hexdigest(plaintext.encode('UTF-8'))
        end

        def mask_plaintext_token(plaintext, prefix = nil)
          resolved = prefix.nil? ? infer_prefix(plaintext) : prefix
          "#{resolved}…#{plaintext.chars.last(MASKED_TAIL_LENGTH).join}"
        end

        def infer_prefix(plaintext)
          plaintext[/\A[a-z]+(?:_[a-z]+)*_/] || DEFAULT_PREFIX
        end

        def constant_time_equal?(left, right)
          a = left.b
          b = right.b
          length = [a.bytesize, b.bytesize].max
          equal = OpenSSL.fixed_length_secure_compare(a.ljust(length, "\0"), b.ljust(length, "\0"))
          equal && a.bytesize == b.bytesize
        end

        def normalize(row)
          attrs = row.transform_keys(&:to_sym).slice(*FIELDS)
          TIME_KEYS.each { |key| attrs[key] = parse_time(attrs[key]) }
          attrs[:created_at] ||= Time.at(0).utc
          attrs.merge(scopes: parse_scopes(attrs[:scopes]), version: 1)
        end

        def parse_time(value)
          return nil if value.nil?
          return value.getutc if value.is_a?(Time)

          Time.parse(value.to_s).getutc
        end

        def parse_scopes(value)
          return value if value.is_a?(Array)
          return [] unless value.is_a?(String)

          parsed = JSON.parse(value)
          parsed.is_a?(Array) ? parsed.map(&:to_s) : []
        rescue JSON::ParserError
          []
        end

        def scope_granted?(api_key, required)
          scopes = Array(api_key[:scopes] || api_key['scopes'])
          scopes.include?('*') || scopes.include?(required.to_s)
        end

        def extract_bearer_or_header(req)
          auth = req.headers['authorization'].to_s
          match = auth.match(/\A(?:Bearer|ApiKey)\s+(\S+)\z/i)
          return match[1] if match

          key = req.headers['x-api-key'].to_s.strip
          key.empty? ? nil : key
        end
      end

      # Port of @molecule/api-resource-api-key: hashed, scoped, expiring API tokens + auth middleware.
      module ApiKey
        TABLE = ApiKeyHelpers::TABLE
        DEFAULT_PREFIX = ApiKeyHelpers::DEFAULT_PREFIX
        PLAINTEXT_BYTES = ApiKeyHelpers::PLAINTEXT_BYTES
        MASKED_TAIL_LENGTH = ApiKeyHelpers::MASKED_TAIL_LENGTH
        SCHEMA_SQL = ApiKeyHelpers::SCHEMA_SQL
        RESOURCE = ApiKeyHelpers::RESOURCE
        ROUTES = [
          { method: 'post', path: '/api-keys', handler: 'create', middlewares: ['authenticate'] }.freeze,
          { method: 'get', path: '/api-keys', handler: 'list', middlewares: ['authenticate'] }.freeze,
          { method: 'post', path: '/api-keys/:id/rotate', handler: 'rotate', middlewares: ['authenticate'] }.freeze,
          { method: 'delete', path: '/api-keys/:id', handler: 'revoke', middlewares: ['authenticate'] }.freeze
        ].freeze

        class << self
          def generate_plaintext_token(prefix = DEFAULT_PREFIX) = ApiKeyHelpers.generate_plaintext_token(prefix)
          def hash_plaintext_token(plaintext) = ApiKeyHelpers.hash_plaintext_token(plaintext)
          def mask_plaintext_token(plaintext, prefix = nil) = ApiKeyHelpers.mask_plaintext_token(plaintext, prefix)
          def constant_time_equal?(left, right) = ApiKeyHelpers.constant_time_equal?(left, right)
          alias constant_time_equal constant_time_equal?

          def scope?(api_key, required) = ApiKeyHelpers.scope_granted?(api_key, required)
          alias has_scope? scope?
          alias has_scope scope?

          def all_scopes?(api_key, required_scopes)
            Array(required_scopes).all? { |scope| scope?(api_key, scope) }
          end
          alias has_all_scopes? all_scopes?
          alias has_all_scopes all_scopes?

          def create_api_key(user_id:, name:, scopes: [], expires_at: nil, prefix: DEFAULT_PREFIX)
            plaintext = generate_plaintext_token(prefix)
            attrs = build_attrs(user_id:, name:, plaintext:, prefix:, scopes:, expires_at:)
            row = Store.create(TABLE, attrs)[:data]
            raise 'Failed to create API key' unless row

            { apiKey: ApiKeyHelpers.normalize(row), plaintext: plaintext }
          end

          def rotate_api_key(id)
            existing = Store.find_by_id(TABLE, id)
            raise 'API key not found' unless existing

            revoke_api_key(id)
            prev = ApiKeyHelpers.normalize(existing)
            create_api_key(user_id: prev[:user_id], name: prev[:name], scopes: prev[:scopes],
                           expires_at: prev[:expires_at])
          end

          def revoke_api_key(id)
            Store.update_by_id(TABLE, id, revoked_at: Time.now.utc)
            nil
          end

          def verify_api_key(plaintext)
            digest = hash_plaintext_token(plaintext.is_a?(String) ? plaintext : '')
            row = Store.find_one(TABLE, [{ field: 'hashed_token', operator: '=', value: digest }])
            return nil unless row

            key = ApiKeyHelpers.normalize(row)
            return nil unless constant_time_equal?(key[:hashed_token], digest)
            return nil if key[:revoked_at] || (key[:expires_at] && key[:expires_at] <= Time.now)

            key
          end

          def record_api_key_use(id)
            Store.update_by_id(TABLE, id, last_used_at: Time.now.utc)
            nil
          end

          def list_api_keys(user_id)
            where = [{ field: 'user_id', operator: '=', value: user_id }]
            Store.find_many(TABLE, where:, orderBy: [{ field: 'created_at', direction: 'desc' }])
                 .map { |row| ApiKeyHelpers.normalize(row) }
          end

          def authenticate_request?(req, res, required_scopes: [], record_use: true)
            token = ApiKeyHelpers.extract_bearer_or_header(req)
            key = token ? verify_api_key(token) : nil
            return fail_auth?(res) unless key
            return fail_scope?(res) unless all_scopes?(key, required_scopes)

            record_api_key_use(key[:id]) if record_use
            attach_key_session(res, key)
            true
          end
          alias authenticate_request authenticate_request?

          private

          def build_attrs(input)
            {
              user_id: input[:user_id], name: input[:name],
              hashed_token: hash_plaintext_token(input[:plaintext]),
              masked: mask_plaintext_token(input[:plaintext], input[:prefix]),
              scopes: Array(input[:scopes]), last_used_at: nil,
              expires_at: input[:expires_at], revoked_at: nil,
              version: ApiKeyHelpers::CURRENT_HASH_VERSION
            }
          end

          def fail_auth?(res)
            HttpHelpers.unauthorized_json(res)
            false
          end

          def fail_scope?(res)
            HttpHelpers.error_json(res, 403, 'apiKey.error.insufficientScope', 'Insufficient API key scope')
            false
          end

          def attach_key_session(res, key)
            res.locals[:api_key] = key
            res.locals[:session] = { userId: key[:user_id], scopes: key[:scopes], apiKeyId: key[:id] }
          end
        end
      end

      # HTTP handlers for managing a user's own API keys.
      module ApiKeyHandlers
        module_function

        def create(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id

          name = extract_name(req.body)
          return invalid_name(res) unless name

          res.status(201).json(serialize_created(ApiKey.create_api_key(**create_params(user_id, req.body))))
        end

        def list(_req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id

          res.json({ 'data' => ApiKey.list_api_keys(user_id).map { |key| serialize_public(key) } })
        end

        def rotate(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id

          existing = owned_key(req.params['id'], user_id)
          return not_found(res) unless existing

          res.status(201).json(serialize_created(ApiKey.rotate_api_key(existing[:id])))
        end

        def revoke(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id

          existing = owned_key(req.params['id'], user_id)
          return not_found(res) unless existing

          ApiKey.revoke_api_key(existing[:id])
          res.status(204).end_response
        end

        def request_handler_map
          { 'create' => method(:create), 'list' => method(:list),
            'rotate' => method(:rotate), 'revoke' => method(:revoke) }
        end

        def extract_name(body)
          name = body.is_a?(Hash) ? body['name'] : nil
          name if name.is_a?(String) && !name.strip.empty?
        end

        def owned_key(id, user_id)
          row = id ? Store.find_by_id(ApiKey::TABLE, id) : nil
          key = row ? ApiKeyHelpers.normalize(row) : nil
          key if key && key[:user_id] == user_id
        end

        def create_params(user_id, body)
          params = { user_id:, name: body['name'], scopes: Array(body['scopes']) }
          params[:prefix] = body['prefix'] if body['prefix'].is_a?(String)
          params[:expires_at] = ApiKeyHelpers.parse_time(body['expiresAt']) if body['expiresAt']
          params
        end

        def serialize_created(result)
          { 'apiKey' => serialize_public(result[:apiKey]), 'plaintext' => result[:plaintext] }
        end

        def serialize_public(key)
          key.except(:hashed_token).transform_keys(&:to_s)
             .transform_values { |v| v.is_a?(Time) ? v.getutc.iso8601(3) : v }
        end

        def invalid_name(res)
          HttpHelpers.error_json(res, 400, 'apiKey.error.validationFailed', 'name is required')
        end

        def not_found(res)
          HttpHelpers.error_json(res, 404, 'apiKey.error.notFound', 'API key not found')
        end
      end
    end
  end
end
