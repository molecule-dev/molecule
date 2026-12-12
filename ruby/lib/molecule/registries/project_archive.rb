# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # The archive writer is mandatory. External-state exporters are optional by kind.
  module ProjectArchive
    extend Interface

    ARCHIVE_FORMAT_VERSION = 3 unless const_defined?(:ARCHIVE_FORMAT_VERSION, false)
    STATE = 'project-archive-external-state' unless const_defined?(:STATE, false)
    configure_interface 'project-archive', missing: 'ProjectArchive provider not configured. ' \
                                                    'Bond a project-archive provider first.'

    def self.register_external_state(instance)
      Bond.bond(STATE, instance.kind, instance)
    end

    def self.external_state_providers = Bond.get_all(STATE)
    def self.external_state_provider(kind) = Bond.get(STATE, kind)
    def self.external_state_providers? = !external_state_providers.empty?
  end
end
