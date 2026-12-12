# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-import-export.
  module ImportExport
    extend Core

    bond_type 'import-export',
              error: "ImportExport provider not configured. Bond one first using bond('import-export', provider)."

    def self.import_csv(table, data, options = nil)
      provider.import_csv(table, data, options)
    end

    def self.import_json(table, data, options = nil)
      provider.import_json(table, data, options)
    end

    def self.export_csv(table, query = nil)
      provider.export_csv(table, query)
    end

    def self.export_json(table, query = nil)
      provider.export_json(table, query)
    end

    def self.export_excel(table, query = nil)
      provider.export_excel(table, query)
    end

    def self.get_job_status(job_id)
      provider.get_job_status(job_id)
    end
  end
end
