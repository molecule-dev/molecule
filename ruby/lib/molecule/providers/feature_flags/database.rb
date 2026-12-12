# frozen_string_literal: true

require 'json'
require 'securerandom'
require 'time'
require_relative '../../database'
require_relative 'evaluator'

module Molecule
  module Providers
    module FeatureFlags
      # Database-backed feature flag provider using Molecule::Database DataStore.
      class Database
        DEFAULT_TABLE = 'feature_flags'

        def initialize(table_name: nil, **compat)
          @table = table_name || compat[:tableName] || DEFAULT_TABLE
        end

        def enabled?(flag, context = nil)
          row = find_row(flag)
          return false unless row

          Evaluator.evaluate_flag?(row_to_flag(row), context)
        end

        alias is_enabled enabled?

        def get_flag(flag)
          row = find_row(flag)
          row ? row_to_flag(row) : nil
        end

        def save_flag(flag)
          now = Time.now.utc.iso8601(3)
          existing = find_row(fetch(flag, :name))
          existing ? update_existing(existing, flag, now) : insert_new(flag, now)
        end

        alias set_flag save_flag

        def all_flags
          rows = Molecule::Database.find_many(@table, { orderBy: [{ field: 'name', direction: 'asc' }] })
          rows.map { |row| row_to_flag(row) }
        end

        alias get_all_flags all_flags

        def delete_flag(flag)
          row = find_row(flag)
          raise "Feature flag not found: #{flag}" unless row

          Molecule::Database.delete_by_id(@table, row['id'])
          nil
        end

        def evaluate_for_user(user_id, flags = nil)
          rows = fetch_rows_for_eval(flags)
          context = { userId: user_id }
          rows.each_with_object({}) do |row, result|
            flag = row_to_flag(row)
            result[flag[:name]] = Evaluator.evaluate_flag?(flag, context)
          end
        end

        private

        def find_row(name)
          opts = { where: [{ field: 'name', operator: '=', value: name }], limit: 1 }
          Molecule::Database.find_many(@table, opts).first
        end

        def fetch_rows_for_eval(flags)
          return Molecule::Database.find_many(@table, {}) unless flags && !flags.empty?

          Molecule::Database.find_many(@table, { where: [{ field: 'name', operator: 'in', value: flags }] })
        end

        def update_existing(existing, flag, now)
          Molecule::Database.update_by_id(@table, existing['id'], write_fields(flag, now))
          build_returned_flag(flag, Time.parse(existing['created_at'].to_s), Time.parse(now))
        end

        def insert_new(flag, now)
          data = write_fields(flag, now).merge(id: SecureRandom.uuid, name: fetch(flag, :name), created_at: now)
          Molecule::Database.create(@table, data)
          stamp = Time.parse(now)
          build_returned_flag(flag, stamp, stamp)
        end

        def write_fields(flag, now)
          rules = fetch(flag, :rules)
          { enabled: fetch(flag, :enabled), description: fetch(flag, :description),
            rules: rules ? JSON.generate(rules) : nil, percentage: fetch(flag, :percentage), updated_at: now }
        end

        def build_returned_flag(flag, created_at, updated_at)
          result = { name: fetch(flag, :name), enabled: fetch(flag, :enabled),
                     createdAt: created_at, updatedAt: updated_at }
          %i[description rules percentage].each do |key|
            val = fetch(flag, key)
            result[key] = val unless val.nil?
          end
          result
        end

        def row_to_flag(row)
          base = { name: row['name'], enabled: truthy?(row['enabled']),
                   createdAt: Time.parse(row['created_at'].to_s), updatedAt: Time.parse(row['updated_at'].to_s) }
          base.merge(optional_flag_fields(row))
        end

        def optional_flag_fields(row)
          { description: row['description'],
            rules: row['rules'].nil? ? nil : parse_rules(row['rules']),
            percentage: row['percentage'] }.compact
        end

        def parse_rules(raw)
          parsed = raw.is_a?(String) ? JSON.parse(raw) : raw
          parsed.map { |rule| rule.transform_keys(&:to_sym) }
        end

        def truthy?(val) = ![nil, false, 0, '0', 'false'].include?(val)
        def fetch(hash, key) = hash.key?(key) ? hash[key] : hash[key.to_s]
      end
    end
  end
end
