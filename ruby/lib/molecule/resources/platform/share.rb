# frozen_string_literal: true

require 'securerandom'
require 'time'
require_relative 'support'

module Molecule
  module Resources
    module Platform
      # Error raised by Share.require_role when a principal lacks the minimum role.
      class ShareForbiddenError < StandardError
        attr_reader :code

        def initialize(message = 'forbidden')
          @code = 'forbidden'
          super
        end
      end

      # Schema, role ordering, validation, and authorizer registry for @molecule/api-resource-share.
      module ShareValidation
        SHARES_TABLE = 'resource-shares'
        LINKS_TABLE = 'resource-share-links'
        SHARE_ROLES = %w[viewer commenter editor owner].freeze
        PRINCIPAL_TYPES = %w[user team public].freeze
        ROLE_RANK = SHARE_ROLES.each_with_index.to_h.freeze

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "resource-shares" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "resourceType" VARCHAR(255) NOT NULL,
            "resourceId" VARCHAR(255) NOT NULL,
            "principalType" VARCHAR(32) NOT NULL CHECK ("principalType" IN ('user', 'team', 'public')),
            "principalId" VARCHAR(255) NOT NULL,
            "role" VARCHAR(32) NOT NULL CHECK ("role" IN ('viewer', 'commenter', 'editor', 'owner')),
            "grantedBy" UUID,
            "expiresAt" TIMESTAMPTZ,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            UNIQUE ("resourceType", "resourceId", "principalType", "principalId")
          );
          CREATE INDEX IF NOT EXISTS "idx_resource_shares_principal"
            ON "resource-shares" ("principalType", "principalId");
          CREATE INDEX IF NOT EXISTS "idx_resource_shares_expiry"
            ON "resource-shares" ("expiresAt");
          CREATE TABLE IF NOT EXISTS "resource-share-links" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "resourceType" VARCHAR(255) NOT NULL,
            "resourceId" VARCHAR(255) NOT NULL,
            "slug" VARCHAR(64) NOT NULL UNIQUE,
            "role" VARCHAR(32) NOT NULL CHECK ("role" IN ('viewer', 'commenter', 'editor', 'owner')),
            "createdBy" UUID,
            "expiresAt" TIMESTAMPTZ,
            "revokedAt" TIMESTAMPTZ,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS "idx_resource_share_links_resource"
            ON "resource-share-links" ("resourceType", "resourceId");
        SQL

        module_function

        def validate_grant_share(input)
          err = Validation.check_object(input)
          return { ok: false, error: err } if err

          issues = []
          map = input.transform_keys(&:to_s)
          data = build_grant_data(map, issues)
          Validation.finish(issues, data)
        end

        def build_grant_data(map, issues)
          data = {
            'resourceType' => Validation.string_field(map, 'resourceType', issues, min: 1, max: 255),
            'resourceId' => Validation.string_field(map, 'resourceId', issues, min: 1, max: 255),
            'principalType' => Validation.enum_field(map, 'principalType', PRINCIPAL_TYPES, issues),
            'principalId' => Validation.string_field(map, 'principalId', issues, min: 1, max: 255),
            'role' => Validation.enum_field(map, 'role', SHARE_ROLES, issues)
          }
          attach_expires_at(map, data, issues)
        end

        def validate_update_share(input)
          err = Validation.check_object(input)
          return { ok: false, error: err } if err

          issues = []
          map = input.transform_keys(&:to_s)
          data = {}
          data['role'] = Validation.enum_field(map, 'role', SHARE_ROLES, issues, optional: true) if map.key?('role')
          Validation.finish(issues, attach_expires_at(map, data, issues))
        end

        def validate_create_share_link(input)
          err = Validation.check_object(input)
          return { ok: false, error: err } if err

          issues = []
          map = input.transform_keys(&:to_s)
          data = {
            'resourceType' => Validation.string_field(map, 'resourceType', issues, min: 1, max: 255),
            'resourceId' => Validation.string_field(map, 'resourceId', issues, min: 1, max: 255),
            'role' => Validation.enum_field(map, 'role', SHARE_ROLES, issues)
          }
          Validation.finish(issues, attach_expires_at(map, data, issues))
        end

        def attach_expires_at(map, data, issues)
          Validation.optional_nullable_datetime(map, 'expiresAt', issues)
          data['expiresAt'] = map['expiresAt'] if map.key?('expiresAt')
          data
        end
      end

      # DataStore ACL grant operations for @molecule/api-resource-share.
      module ShareGrantService
        TABLE = ShareValidation::SHARES_TABLE
        ROLE_RANK = ShareValidation::ROLE_RANK

        module_function

        def compare_roles(first, second) = ROLE_RANK.fetch(first) - ROLE_RANK.fetch(second)
        def role_satisfies?(role, required) = ROLE_RANK.fetch(role) >= ROLE_RANK.fetch(required)

        def expired?(timestamp, now_ms = Time.now.to_f * 1000.0)
          return false if timestamp.nil? || timestamp == ''

          (Time.parse(timestamp.to_s).to_f * 1000.0) <= now_ms
        rescue ArgumentError
          true
        end

        def grant_share(input)
          attrs = input.transform_keys(&:to_s)
          identity = share_identity(attrs)
          changes = { role: attrs.fetch('role'), expiresAt: attrs.fetch('expiresAt', nil) }
          existing = Store.find_one(TABLE, identity)
          return HttpHelpers.stringify_row(Store.update_by_id(TABLE, existing['id'], changes)[:data]) if existing

          create_or_update_grant(attrs, identity, changes)
        end

        def create_or_update_grant(attrs, identity, changes)
          row = Store.create(TABLE, grant_row_attrs(attrs, changes))[:data]
          HttpHelpers.stringify_row(row)
        rescue StandardError => e
          raise unless duplicate_grant?(e)

          concurrent = Store.find_one(TABLE, identity) || raise(e)
          HttpHelpers.stringify_row(Store.update_by_id(TABLE, concurrent['id'], changes)[:data] || raise(e))
        end

        def get_share_by_id(id)
          HttpHelpers.stringify_row(Store.find_one(TABLE, [{ field: 'id', operator: '=', value: id }]))
        end

        def update_share(id, patch)
          map = patch.transform_keys(&:to_s)
          next_vals = {}
          next_vals[:role] = map['role'] if map.key?('role')
          next_vals[:expiresAt] = map['expiresAt'] if map.key?('expiresAt')
          return get_share_by_id(id) if next_vals.empty?

          HttpHelpers.stringify_row(Store.update_by_id(TABLE, id, next_vals)[:data])
        end

        def revoke_share(resource_type, resource_id, principal_type, principal_id)
          Store.delete_many(TABLE, share_identity(
                                     'resourceType' => resource_type, 'resourceId' => resource_id,
                                     'principalType' => principal_type, 'principalId' => principal_id
                                   ))
          nil
        end

        def revoke_share_by_id(id)
          Store.delete_many(TABLE, [{ field: 'id', operator: '=', value: id }])
          nil
        end

        def list_shares(resource_type, resource_id, options = {})
          opts = options.transform_keys(&:to_sym)
          where = list_where(resource_type, resource_id, opts[:principalType])
          limit = opts.fetch(:limit, 50)
          offset = opts.fetch(:offset, 0)
          rows = Store.find_many(TABLE, where:, orderBy: [{ field: 'createdAt', direction: 'desc' }],
                                        limit:, offset:)
          { 'data' => rows.map { |r| HttpHelpers.stringify_row(r) }, 'total' => Store.count(TABLE, where),
            'limit' => limit, 'offset' => offset }
        end

        def list_shares_for_user(user_id)
          now_ms = Time.now.to_f * 1000.0
          where = [{ field: 'principalType', operator: '=', value: 'user' },
                   { field: 'principalId', operator: '=', value: user_id }]
          Store.find_many(TABLE, where:).map { |r| HttpHelpers.stringify_row(r) }
               .reject { |r| expired?(r['expiresAt'], now_ms) }
        end

        def get_principal_role(resource_type, resource_id, principal_type, principal_id)
          where = share_identity('resourceType' => resource_type, 'resourceId' => resource_id,
                                 'principalType' => principal_type, 'principalId' => principal_id)
          share = HttpHelpers.stringify_row(Store.find_one(TABLE, where))
          share && !expired?(share['expiresAt']) ? share['role'] : nil
        end

        def get_effective_role(resource_type, resource_id, user_id, team_ids = [])
          collect_roles(resource_type, resource_id, user_id, team_ids).max { |a, b| compare_roles(a, b) }
        end

        def collect_roles(resource_type, resource_id, user_id, team_ids)
          roles = []
          roles << get_principal_role(resource_type, resource_id, 'user', user_id) if user_id
          Array(team_ids).each { |tid| roles << get_principal_role(resource_type, resource_id, 'team', tid) }
          roles << get_principal_role(resource_type, resource_id, 'public', '*')
          roles.compact
        end

        def share_identity(attrs)
          %w[resourceType resourceId principalType principalId].map do |field|
            { field:, operator: '=', value: attrs.fetch(field) }
          end
        end

        def grant_row_attrs(attrs, changes)
          { resourceType: attrs.fetch('resourceType'), resourceId: attrs.fetch('resourceId'),
            principalType: attrs.fetch('principalType'), principalId: attrs.fetch('principalId'),
            grantedBy: attrs.fetch('grantedBy', nil), **changes }
        end

        def list_where(resource_type, resource_id, principal_type)
          where = [{ field: 'resourceType', operator: '=', value: resource_type },
                   { field: 'resourceId', operator: '=', value: resource_id }]
          where << { field: 'principalType', operator: '=', value: principal_type } if principal_type
          where
        end

        def duplicate_grant?(error) = /unique constraint|duplicate key/i.match?(error.message.to_s)
      end

      # DataStore public share-link operations for @molecule/api-resource-share.
      module ShareLinkService
        TABLE = ShareValidation::LINKS_TABLE

        module_function

        def generate_slug = SecureRandom.hex(16)

        def create_share_link(input)
          attrs = input.transform_keys(&:to_s)
          row = Store.create(
            TABLE,
            resourceType: attrs.fetch('resourceType'), resourceId: attrs.fetch('resourceId'),
            slug: generate_slug, role: attrs.fetch('role'),
            createdBy: attrs.fetch('createdBy', nil), expiresAt: attrs.fetch('expiresAt', nil), revokedAt: nil
          )[:data]
          HttpHelpers.stringify_row(row)
        end

        def get_share_link_by_id(id)
          HttpHelpers.stringify_row(Store.find_one(TABLE, [{ field: 'id', operator: '=', value: id }]))
        end

        def revoke_share_link(id)
          where = [{ field: 'id', operator: '=', value: id }, { field: 'revokedAt', operator: 'is_null' }]
          Store.update_many(TABLE, where, revokedAt: HttpHelpers.iso_now)
          get_share_link_by_id(id)
        end

        def list_share_links(resource_type, resource_id)
          where = [{ field: 'resourceType', operator: '=', value: resource_type },
                   { field: 'resourceId', operator: '=', value: resource_id }]
          Store.find_many(TABLE, where:, orderBy: [{ field: 'createdAt', direction: 'desc' }])
               .map { |r| HttpHelpers.stringify_row(r) }
        end

        def resolve_share_link(slug)
          link = HttpHelpers.stringify_row(Store.find_one(TABLE, [{ field: 'slug', operator: '=', value: slug }]))
          return nil if link.nil? || link['revokedAt'] || ShareGrantService.expired?(link['expiresAt'])

          link
        end
      end
    end
  end
end
