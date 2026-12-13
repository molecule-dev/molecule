# frozen_string_literal: true

require_relative 'support'

module Molecule
  module Resources
    module Platform
      # Shallow JSON snapshot diffing and deep equality for @molecule/api-resource-version-history.
      module VersionDiff
        module_function

        def json_equal?(left, right)
          return true if same_scalar?(left, right)
          return arrays_equal?(left, right) if left.is_a?(Array) && right.is_a?(Array)
          return hashes_equal?(left, right) if left.is_a?(Hash) && right.is_a?(Hash)

          false
        end

        def same_scalar?(left, right)
          return true if left.equal?(right)
          return left == right if left.is_a?(Numeric) && right.is_a?(Numeric)
          return left == right if left.is_a?(String) && right.is_a?(String)

          false
        end

        def arrays_equal?(left, right)
          return false unless left.length == right.length

          left.each_with_index.all? { |item, idx| json_equal?(item, right[idx]) }
        end

        def hashes_equal?(left, right)
          return false unless left.size == right.size

          left.all? { |key, val| right.key?(key) && json_equal?(val, right[key]) }
        end

        def diff_snapshots(before, after)
          return diff_initial(after) if before.nil?
          return diff_non_object(before, after) unless before.is_a?(Hash) && after.is_a?(Hash)

          diff_objects(before, after)
        end

        def diff_initial(after)
          return { '$value' => { 'after' => after } } unless after.is_a?(Hash)

          after.transform_values { |val| { 'after' => val } }
        end

        def diff_non_object(before, after)
          json_equal?(before, after) ? {} : { '$value' => { 'before' => before, 'after' => after } }
        end

        def diff_objects(before, after)
          changes = {}
          (before.keys | after.keys).each do |key|
            change = diff_entry(before, after, key)
            changes[key] = change if change
          end
          changes
        end

        def diff_entry(before, after, key)
          has_before = before.key?(key)
          has_after = after.key?(key)
          return nil if has_before == has_after && json_equal?(before[key], after[key])

          entry = {}
          entry['before'] = before[key] if has_before
          entry['after'] = after[key] if has_after
          entry
        end
      end

      # Ownership resolver registry and schema validators for @molecule/api-resource-version-history.
      module VersionHistoryRegistry
        TABLE = 'versions'
        VERSION_HISTORY_PERMISSION_ACTION = 'manage'
        VERSION_HISTORY_PERMISSION_RESOURCE = 'versionHistory'
        VERSION_HISTORY_ADMIN_PERMISSION =
          "#{VERSION_HISTORY_PERMISSION_RESOURCE}:#{VERSION_HISTORY_PERMISSION_ACTION}".freeze

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "versions" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "resourceType" VARCHAR(255) NOT NULL,
            "resourceId" VARCHAR(255) NOT NULL,
            "version" INTEGER NOT NULL CHECK ("version" >= 1),
            "userId" UUID,
            "snapshot" JSONB NOT NULL,
            "changes" JSONB,
            "reason" TEXT,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            CONSTRAINT "uq_versions_resource_version" UNIQUE ("resourceType", "resourceId", "version")
          );
          CREATE INDEX IF NOT EXISTS "idx_versions_created" ON "versions" ("createdAt");
          CREATE INDEX IF NOT EXISTS "idx_versions_user" ON "versions" ("userId");
        SQL

        @resolvers = {}

        class << self
          def register_ownership_resolver(resource_type, resolver = nil, &block)
            @resolvers[resource_type.to_s] = resolver || block
          end

          def get_ownership_resolver(resource_type) = @resolvers[resource_type.to_s]
          def unregister_ownership_resolver?(resource_type) = !@resolvers.delete(resource_type.to_s).nil?
          alias unregister_ownership_resolver unregister_ownership_resolver?
          def clear_ownership_resolvers = @resolvers.clear

          def validate_create_version(input)
            err = Validation.check_object(input)
            return { ok: false, error: err } if err

            issues = []
            map = input.transform_keys(&:to_s)
            issues << 'snapshot: Invalid input' unless map.key?('snapshot') && Validation.json_value?(map['snapshot'])
            Validation.optional_nullable_string(map, 'reason', issues, max: 2000)
            data = { 'snapshot' => map['snapshot'] }
            data['reason'] = map['reason'] if map.key?('reason')
            Validation.finish(issues, data)
          end

          def validate_restore_version(input)
            err = Validation.check_object(input)
            return { ok: false, error: err } if err

            issues = []
            map = input.transform_keys(&:to_s)
            Validation.optional_nullable_string(map, 'reason', issues, max: 2000)
            data = map.key?('reason') ? { 'reason' => map['reason'] } : {}
            Validation.finish(issues, data)
          end
        end
      end

      # Append-only DataStore business logic for @molecule/api-resource-version-history.
      module VersionHistoryService
        TABLE = VersionHistoryRegistry::TABLE

        module_function

        def create_version(input)
          attrs = input.transform_keys(&:to_s)
          previous = get_latest_version(attrs.fetch('resourceType'), attrs.fetch('resourceId'))
          changes = previous ? VersionDiff.diff_snapshots(previous['snapshot'], attrs['snapshot']) : nil
          row = Store.create(TABLE, build_version_attrs(attrs, previous, changes))[:data]
          raise 'Failed to create version' unless row

          HttpHelpers.stringify_row(row)
        end

        def build_version_attrs(attrs, previous, changes)
          {
            resourceType: attrs.fetch('resourceType'), resourceId: attrs.fetch('resourceId'),
            version: previous ? previous['version'].to_i + 1 : 1,
            userId: attrs.fetch('userId', nil), snapshot: attrs.fetch('snapshot'),
            changes:, reason: attrs.fetch('reason', nil)
          }
        end

        def get_latest_version(resource_type, resource_id)
          rows = Store.find_many(TABLE, where: resource_where(resource_type, resource_id),
                                        orderBy: [{ field: 'version', direction: 'desc' }], limit: 1)
          HttpHelpers.stringify_row(rows.first)
        end

        def get_versions_for_resource(resource_type, resource_id, options = {})
          opts = options.transform_keys(&:to_sym)
          where = resource_where(resource_type, resource_id)
          limit = opts.fetch(:limit, 20)
          offset = opts.fetch(:offset, 0)
          rows = Store.find_many(TABLE, where:, orderBy: [{ field: 'version', direction: 'desc' }],
                                        limit:, offset:)
          { 'data' => rows.map { |r| HttpHelpers.stringify_row(r) }, 'total' => Store.count(TABLE, where),
            'limit' => limit, 'offset' => offset }
        end

        def get_version_by_id(version_id)
          HttpHelpers.stringify_row(Store.find_by_id(TABLE, version_id))
        end

        def get_version_by_number(resource_type, resource_id, version)
          where = resource_where(resource_type, resource_id) + [{ field: 'version', operator: '=', value: version }]
          HttpHelpers.stringify_row(Store.find_one(TABLE, where))
        end

        def diff_versions(from_id, to_id)
          first = get_version_by_id(from_id)
          second = get_version_by_id(to_id)
          return nil unless same_resource?(first, second)

          from, to = first['version'].to_i <= second['version'].to_i ? [first, second] : [second, first]
          { 'from' => from, 'to' => to, 'changes' => VersionDiff.diff_snapshots(from['snapshot'], to['snapshot']) }
        end

        def restore_version(version_id, user_id, reason = nil)
          target = get_version_by_id(version_id)
          return nil unless target

          create_version(
            resourceType: target['resourceType'], resourceId: target['resourceId'],
            snapshot: target['snapshot'], userId: user_id,
            reason: reason.nil? ? "Restored from version #{target['version']}" : reason
          )
        end

        def delete_versions_for_resource(resource_type, resource_id)
          Store.delete_many(TABLE, resource_where(resource_type, resource_id))[:affected].to_i
        end

        def get_version_count(resource_type, resource_id)
          Store.count(TABLE, resource_where(resource_type, resource_id))
        end

        def resource_where(resource_type, resource_id)
          [{ field: 'resourceType', operator: '=', value: resource_type },
           { field: 'resourceId', operator: '=', value: resource_id }]
        end

        def same_resource?(first, second)
          first && second && first['resourceType'] == second['resourceType'] &&
            first['resourceId'] == second['resourceId']
        end
      end
    end
  end
end
