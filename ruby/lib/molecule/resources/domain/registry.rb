# frozen_string_literal: true

require_relative 'course'
require_relative 'grade'
require_relative 'journal_entry'
require_relative 'medication'
require_relative 'readings'
require_relative 'firmware'

module Molecule
  module Resources
    # Registry for the 6 Domain resource packages (Education, Health & Firmware).
    module Domain
      RESOURCES = [Course, Grade, JournalEntry, Medication, Readings, Firmware].freeze

      class << self
        def prepare_all(db = nil)
          RESOURCES.each { |resource| resource.prepare(db) }
        end

        def mount_all(router = Router.new, require_device_token: nil, prefixes: {})
          router.mount_declarative(Grade::ROUTES, Grade.request_handler_map)
          JournalEntry.mount_journal_entry_routes(router, prefix: prefixes.fetch(:journal, '/journal'))
          Medication.mount_medication_routes(router, prefix: prefixes.fetch(:medications, '/medications'))
          Readings.mount_readings_routes(router, prefix: prefixes.fetch(:readings, '/readings'))
          mount_firmware(router, require_device_token, prefixes.fetch(:firmware, '/firmware')) if require_device_token
          router
        end

        private

        def mount_firmware(router, require_device_token, prefix)
          Firmware.mount_firmware_routes(router, require_device_token:, prefix:)
        end
      end
    end
  end
end
