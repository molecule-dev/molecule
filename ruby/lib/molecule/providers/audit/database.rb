# frozen_string_literal: true

require 'json'
require 'securerandom'
require 'time'
require_relative '../../database'
require_relative 'format'

module Molecule
  module Providers
    module Audit
      # Database-backed audit provider using Molecule::Database DataStore.
      class Database
        DEFAULT_TABLE = 'audit_log'
        ORDER_BY = [
          { field: 'timestamp', direction: 'desc' },
          { field: 'id', direction: 'desc' }
        ].freeze

        def initialize(table_name: nil, **compat)
          @table = table_name || compat[:tableName] || DEFAULT_TABLE
        end

        def log(entry)
          Molecule::Database.create(@table, build_row(entry))
          nil
        end

        def query(query_options = {})
          where = build_where(query_options)
          page, per_page = Format.page_bounds(query_options)
          options = { where:, orderBy: ORDER_BY, limit: per_page, offset: (page - 1) * per_page }
          rows = Molecule::Database.find_many(@table, options)
          total = Molecule::Database.count(@table, where)
          { data: rows.map { |row| row_to_record(row) }, total:, page:, perPage: per_page,
            totalPages: (total.to_f / per_page).ceil }
        end

        def export(query_options = {}, format = 'json')
          where = build_where(query_options)
          rows = Molecule::Database.find_many(@table, { where:, orderBy: ORDER_BY })
          Format.export_records(rows.map { |row| row_to_record(row) }, format)
        end

        private

        def build_row(entry)
          details = Format.fetch_opt(entry, :details, :details)
          { id: SecureRandom.uuid, actor: Format.fetch_opt(entry, :actor, :actor),
            action: Format.fetch_opt(entry, :action, :action),
            resource: Format.fetch_opt(entry, :resource, :resource),
            resource_id: Format.fetch_opt(entry, :resource_id, :resourceId),
            details: details ? JSON.generate(details) : nil,
            ip: Format.fetch_opt(entry, :ip, :ip),
            user_agent: Format.fetch_opt(entry, :user_agent, :userAgent),
            timestamp: Time.now.utc.iso8601(3) }
        end

        def build_where(query_options)
          where = []
          append_eq(where, 'actor', Format.fetch_opt(query_options, :actor, :actor))
          append_eq(where, 'action', Format.fetch_opt(query_options, :action, :action))
          append_eq(where, 'resource', Format.fetch_opt(query_options, :resource, :resource))
          append_eq(where, 'resource_id', Format.fetch_opt(query_options, :resource_id, :resourceId))
          append_dates(where, query_options)
          where
        end

        def append_eq(where, field, value)
          where << { field:, operator: '=', value: } if value
        end

        def append_dates(where, query_options)
          start_date = Format.fetch_opt(query_options, :start_date, :startDate)
          end_date = Format.fetch_opt(query_options, :end_date, :endDate)
          where << { field: 'timestamp', operator: '>=', value: Format.to_iso(start_date) } if start_date
          where << { field: 'timestamp', operator: '<=', value: Format.to_iso(end_date) } if end_date
        end

        def row_to_record(row)
          base = { id: row['id'], actor: row['actor'], action: row['action'],
                   resource: row['resource'], timestamp: Format.parse_time(row['timestamp']) }
          base.merge(optional_row_fields(row))
        end

        def optional_row_fields(row)
          { resourceId: row['resource_id'],
            details: row['details'].nil? ? nil : parse_details(row['details']),
            ip: row['ip'], userAgent: row['user_agent'] }.compact
        end

        def parse_details(raw)
          raw.is_a?(String) ? JSON.parse(raw) : raw
        end
      end
    end
  end
end
