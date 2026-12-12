# frozen_string_literal: true

require 'time'
require_relative 'support'

module Molecule
  module Resources
    module Platform
      # Restore-callback registry and schema validation for @molecule/api-trash.
      module TrashRegistry
        MAX_TTL_MS = 3_153_600_000_000
        TABLE = 'trashedItems'
        TRASH_PERMISSION_ACTION = 'manage'
        TRASH_PERMISSION_RESOURCE = 'trash'
        TRASH_ADMIN_PERMISSION = "#{TRASH_PERMISSION_RESOURCE}:#{TRASH_PERMISSION_ACTION}".freeze

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "trashedItems" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "resourceType" VARCHAR(255) NOT NULL,
            "resourceId" VARCHAR(255) NOT NULL,
            "userId" UUID,
            "snapshot" JSONB NOT NULL,
            "reason" TEXT,
            "trashedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "expiresAt" TIMESTAMPTZ,
            "restoredAt" TIMESTAMPTZ,
            "restoredBy" UUID,
            "purgedAt" TIMESTAMPTZ,
            CONSTRAINT "uq_trashed_items_resource_active" UNIQUE ("resourceType", "resourceId", "trashedAt")
          );
          CREATE INDEX IF NOT EXISTS "idx_trashed_items_user" ON "trashedItems" ("userId");
          CREATE INDEX IF NOT EXISTS "idx_trashed_items_trashed_at" ON "trashedItems" ("trashedAt");
          CREATE INDEX IF NOT EXISTS "idx_trashed_items_expires_at" ON "trashedItems" ("expiresAt");
          CREATE INDEX IF NOT EXISTS "idx_trashed_items_restored_at" ON "trashedItems" ("restoredAt");
          CREATE INDEX IF NOT EXISTS "idx_trashed_items_purged_at" ON "trashedItems" ("purgedAt");
        SQL

        @callbacks = {}

        class << self
          def register_restore_callback(resource_type, callback = nil, &block)
            @callbacks[resource_type.to_s] = callback || block
          end

          def get_restore_callback(resource_type) = @callbacks[resource_type.to_s]
          def unregister_restore_callback?(resource_type) = !@callbacks.delete(resource_type.to_s).nil?
          alias unregister_restore_callback unregister_restore_callback?
          def clear_restore_callbacks = @callbacks.clear

          def validate_trash_item(input)
            err = Validation.check_object(input)
            return { ok: false, error: err } if err

            issues = []
            map = input.transform_keys(&:to_s)
            data = build_trash_data(map, issues)
            Validation.finish(issues, data)
          end

          def validate_restore_from_trash(input)
            err = Validation.check_object(input)
            return { ok: false, error: err } if err

            issues = []
            map = input.transform_keys(&:to_s)
            Validation.optional_nullable_string(map, 'reason', issues, max: 2000)
            data = map.key?('reason') ? { 'reason' => map['reason'] } : {}
            Validation.finish(issues, data)
          end

          private

          def build_trash_data(map, issues)
            issues << 'snapshot: Invalid input' unless map.key?('snapshot') && Validation.json_value?(map['snapshot'])
            Validation.optional_nullable_string(map, 'reason', issues, max: 2000)
            Validation.optional_positive_int(map, 'ttlMs', issues, max: MAX_TTL_MS)
            data = { 'snapshot' => map['snapshot'] }
            data['reason'] = map['reason'] if map.key?('reason')
            data['ttlMs'] = map['ttlMs'] if map.key?('ttlMs')
            data
          end
        end
      end

      # DataStore business logic service for @molecule/api-trash.
      module TrashService
        TABLE = TrashRegistry::TABLE
        MAX_DATE_SEC = 8.64e12

        module_function

        def active_only_where
          [{ field: 'restoredAt', operator: 'is_null' }, { field: 'purgedAt', operator: 'is_null' }]
        end

        def trash_item(input)
          attrs = input.transform_keys(&:to_s)
          row = Store.create(TABLE, build_row_attrs(attrs))[:data]
          raise 'Failed to trash item' unless row

          HttpHelpers.stringify_row(row)
        end

        def build_row_attrs(attrs)
          {
            resourceType: attrs.fetch('resourceType'), resourceId: attrs.fetch('resourceId'),
            userId: attrs.fetch('userId', nil), snapshot: attrs.fetch('snapshot'),
            reason: attrs.fetch('reason', nil), expiresAt: compute_expires_at(attrs['ttlMs']),
            restoredAt: nil, restoredBy: nil, purgedAt: nil
          }
        end

        def compute_expires_at(ttl_ms)
          return nil unless ttl_ms.is_a?(Numeric) && ttl_ms.finite? && ttl_ms.positive?

          clamped_sec = [ttl_ms.to_f, TrashRegistry::MAX_TTL_MS.to_f].min / 1000.0
          Time.at([Time.now.to_f + clamped_sec, MAX_DATE_SEC].min).utc.iso8601(3)
        end

        def get_active_trashed_item(resource_type, resource_id)
          where = [{ field: 'resourceType', operator: '=', value: resource_type },
                   { field: 'resourceId', operator: '=', value: resource_id }] + active_only_where
          HttpHelpers.stringify_row(Store.find_one(TABLE, where))
        end

        def get_trashed_item_by_id(trash_id)
          HttpHelpers.stringify_row(Store.find_by_id(TABLE, trash_id))
        end

        def list_trashed_items(options = {})
          opts = options.transform_keys(&:to_sym)
          where = filter_where(opts)
          limit = opts.fetch(:limit, 20)
          offset = opts.fetch(:offset, 0)
          rows = Store.find_many(TABLE, where:, orderBy: [{ field: 'trashedAt', direction: 'desc' }],
                                        limit:, offset:)
          { 'data' => rows.map { |r| HttpHelpers.stringify_row(r) }, 'total' => Store.count(TABLE, where),
            'limit' => limit, 'offset' => offset }
        end

        def count_trashed_items(options = {})
          Store.count(TABLE, filter_where(options.transform_keys(&:to_sym)))
        end

        def restore_from_trash(trash_id, user_id, callback = nil, &block)
          target = get_trashed_item_by_id(trash_id)
          return nil if target.nil? || target['restoredAt'] || target['purgedAt']

          (callback || block).call(target['snapshot'], target)
          updated = Store.update_by_id(TABLE, trash_id, restoredAt: HttpHelpers.iso_now, restoredBy: user_id)[:data]
          raise 'Failed to update trash row after restore' unless updated

          { 'trashedItem' => HttpHelpers.stringify_row(updated), 'callbackSucceeded' => true }
        end

        def purge_item(trash_id)
          target = get_trashed_item_by_id(trash_id)
          return nil if target.nil? || target['purgedAt']

          updated = Store.update_by_id(TABLE, trash_id, purgedAt: HttpHelpers.iso_now)[:data]
          HttpHelpers.stringify_row(updated)
        end

        def purge_item_hard?(trash_id)
          Store.delete_by_id(TABLE, trash_id)[:affected].to_i.positive?
        end

        def purge_expired(now = Time.now)
          ts = HttpHelpers.iso_now(now)
          where = [{ field: 'expiresAt', operator: '<=', value: ts }] + active_only_where
          Store.update_many(TABLE, where, purgedAt: ts)[:affected].to_i
        end

        def delete_trash_for_resource(resource_type, resource_id)
          where = [{ field: 'resourceType', operator: '=', value: resource_type },
                   { field: 'resourceId', operator: '=', value: resource_id }]
          Store.delete_many(TABLE, where)[:affected].to_i
        end

        def filter_where(opts)
          where = []
          where << { field: 'resourceType', operator: '=', value: opts[:resourceType] } if present?(opts[:resourceType])
          where << { field: 'userId', operator: '=', value: opts[:userId] } if present?(opts[:userId])
          where.concat(active_only_where) unless opts[:includeInactive]
          where
        end

        def present?(val) = val.is_a?(String) && !val.empty?
      end
    end
  end
end
