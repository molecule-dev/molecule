# frozen_string_literal: true

require_relative '../support'

module Molecule
  module Resources
    module Collaboration
      module FeatureFlag
        FLAGS_TABLE = 'feature_flags'
        RULES_TABLE = 'feature_flag_targeting_rules'
        FLAG_TYPES = %w[boolean multivariate string number].freeze
        FLAG_STATES = %w[on off killed scheduled].freeze

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "feature_flags" (
            "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "user_id" uuid NOT NULL,
            "project_id" uuid,
            "key" varchar(120) NOT NULL,
            "name" varchar(255) NOT NULL,
            "description" text,
            "flag_type" varchar(32) NOT NULL DEFAULT 'boolean'
              CHECK ("flag_type" IN ('boolean', 'multivariate', 'string', 'number')),
            "default_value" jsonb,
            "rollout_percentage" smallint NOT NULL DEFAULT 0 CHECK ("rollout_percentage" BETWEEN 0 AND 100),
            "is_enabled" boolean NOT NULL DEFAULT false,
            "state" varchar(20) NOT NULL DEFAULT 'off' CHECK ("state" IN ('on', 'off', 'killed', 'scheduled')),
            "environment" varchar(64) NOT NULL DEFAULT 'production',
            "stale_days" smallint NOT NULL DEFAULT 30 CHECK ("stale_days" >= 0),
            "created_at" timestamptz NOT NULL DEFAULT current_timestamp,
            "updated_at" timestamptz NOT NULL DEFAULT current_timestamp,
            UNIQUE ("user_id", "project_id", "key", "environment")
          );
          CREATE UNIQUE INDEX IF NOT EXISTS "feature_flags_unscoped_key_index"
            ON "feature_flags" ("user_id", "environment",
              (CAST(CASE WHEN "project_id" IS NULL THEN "key" END AS TEXT)));
          CREATE INDEX IF NOT EXISTS "feature_flags_project_id_index" ON "feature_flags" ("project_id");
          CREATE INDEX IF NOT EXISTS "feature_flags_state_index" ON "feature_flags" ("state");
          CREATE INDEX IF NOT EXISTS "feature_flags_environment_index" ON "feature_flags" ("environment");
          CREATE TABLE IF NOT EXISTS "feature_flag_targeting_rules" (
            "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "flag_id" uuid NOT NULL REFERENCES "feature_flags"("id") ON DELETE CASCADE,
            "attribute" varchar(120) NOT NULL,
            "operator" varchar(40) NOT NULL,
            "value" jsonb,
            "serve_value" jsonb,
            "priority" integer NOT NULL DEFAULT 100 CHECK ("priority" BETWEEN 0 AND 10000),
            "description" text,
            "created_at" timestamptz NOT NULL DEFAULT current_timestamp
          );
          CREATE INDEX IF NOT EXISTS "feature_flag_targeting_rules_flag_priority_index"
            ON "feature_flag_targeting_rules" ("flag_id", "priority");
        SQL

        # Pure data-access service for feature flags and targeting rules.
        module Service
          module_function

          def list_flags_for_user(user_id, opts = {})
            o = Support.normalize_hash(opts)
            page = o['page'] || 1
            limit = o['limit'] || 50
            where = build_flag_where(user_id, o)
            order = [{ field: 'updated_at', direction: 'desc' }, { field: 'created_at', direction: 'desc' }]
            data = Database.find_many(FLAGS_TABLE, where:, orderBy: order, limit:, offset: (page - 1) * limit)
            { 'data' => data, 'total' => Database.count(FLAGS_TABLE, where), 'page' => page, 'limit' => limit }
          end

          def build_flag_where(user_id, opts)
            where = [{ field: 'user_id', operator: '=', value: user_id }]
            %w[project_id environment state].each do |k|
              where << { field: k, operator: '=', value: opts[k] } if opts[k]
            end
            where
          end

          def get_flag_for_user(flag_id, user_id)
            row = Database.find_by_id(FLAGS_TABLE, flag_id)
            row && row['user_id'] == user_id ? row : nil
          end

          def create_flag_for_user(user_id, data)
            d = Support.normalize_hash(data)
            default_val = d.key?('default_value') ? d['default_value'] : false
            attrs = {
              user_id:, project_id: d['project_id'], key: d['key'], name: d['name'], description: d['description'],
              flag_type: d['flag_type'] || 'boolean', default_value: default_val,
              rollout_percentage: d['rollout_percentage'] || 0, is_enabled: d['is_enabled'] || false, state: 'off',
              environment: d['environment'] || 'production', stale_days: d['stale_days'] || 30
            }
            Database.create(FLAGS_TABLE, attrs)[:data]
          end

          def update_flag_for_user(flag_id, user_id, patch)
            existing = get_flag_for_user(flag_id, user_id)
            return nil unless existing

            Database.update_by_id(FLAGS_TABLE, flag_id, Support.normalize_hash(patch))
            Database.find_by_id(FLAGS_TABLE, flag_id)
          end

          def delete_flag_for_user?(flag_id, user_id)
            return false unless get_flag_for_user(flag_id, user_id)

            Database.delete_by_id(FLAGS_TABLE, flag_id)
            true
          end

          alias delete_flag_for_user delete_flag_for_user?

          def list_rules_for_flag(flag_id, user_id)
            return nil unless get_flag_for_user(flag_id, user_id)

            Database.find_many(RULES_TABLE, where: [{ field: 'flag_id', operator: '=', value: flag_id }],
                                            orderBy: [{ field: 'priority', direction: 'asc' }])
          end

          def add_rule_to_flag(flag_id, user_id, data)
            return nil unless get_flag_for_user(flag_id, user_id)

            d = Support.normalize_hash(data)
            attrs = { flag_id:, attribute: d['attribute'], operator: d['operator'], value: d['value'],
                      serve_value: d['serve_value'], priority: d['priority'] || 100, description: d['description'] }
            Database.create(RULES_TABLE, attrs)[:data]
          end

          def delete_rule?(rule_id, flag_id, user_id)
            return false unless get_flag_for_user(flag_id, user_id)

            rule = Database.find_by_id(RULES_TABLE, rule_id)
            return false unless rule && rule['flag_id'] == flag_id

            Database.delete_by_id(RULES_TABLE, rule_id)
            true
          end

          alias delete_rule delete_rule?
        end
      end
    end
  end
end
