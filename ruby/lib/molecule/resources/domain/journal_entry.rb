# frozen_string_literal: true

require_relative 'journal_entry/mount'

module Molecule
  module Resources
    module Domain
      # Ruby port of @molecule/api-resource-journal-entry (1.1.1).
      module JournalEntry
        class << self
          def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)
          def level_by_score(score) = MoodHelpers.level_by_score(score)
          def normalize_score(score) = MoodHelpers.normalize_score(score)
          def format_export(records, fmt) = Export.format_export(records, fmt)
          def mount_journal_entry_routes(router, prefix: '') = Mount.mount_journal_entry_routes(router, prefix:)

          def create_journal_entry_router
            router = Router.new
            Mount.mount_journal_entry_routes(router)
            router
          end
        end
      end
    end
  end
end
