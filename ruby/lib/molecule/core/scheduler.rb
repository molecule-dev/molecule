# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-scheduler.
  module Scheduler
    extend Core

    bond_type 'scheduler', error: 'Scheduler provider not configured. Call setProvider() first.', required: false
    optional_provider

    def self.schedule(task)
      provider.schedule(task)
      nil
    end

    def self.unschedule(name)
      provider.unschedule(name)
    end

    def self.get_status(name)
      provider.get_status(name)
    end

    def self.all_statuses
      provider.get_all_statuses
    end

    def self.start
      provider.start
      nil
    end

    def self.stop
      provider.stop
      nil
    end
  end
end
