# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-reporting.
  module Reporting
    extend Core

    bond_type 'reporting', error: 'Reporting provider not configured. Call setProvider() first.'

    def self.aggregate(query)
      provider.aggregate(query)
    end

    def self.time_series(query)
      provider.time_series(query)
    end

    def self.export_report(query, format)
      provider.export(query, format)
    end

    def self.schedule_report(report)
      provider.schedule(report)
    end

    def self.cancel_schedule(schedule_id)
      provider.cancel_schedule(schedule_id)
    end
  end
end
