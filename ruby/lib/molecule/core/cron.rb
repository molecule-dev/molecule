# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-cron.
  module Cron
    extend Core

    bond_type 'cron', error: "Cron provider not configured. Bond one first using bond('cron', provider)."

    def self.schedule(name, cron, handler, options = nil)
      provider.schedule(name, cron, handler, options)
    end

    def self.cancel(job_id)
      provider.cancel(job_id)
    end

    def self.list
      provider.list
    end

    def self.pause(job_id)
      provider.pause(job_id)
    end

    def self.resume(job_id)
      provider.resume(job_id)
    end

    def self.run_now(job_id)
      provider.run_now(job_id)
    end

    def self.close
      provider.close if provider.respond_to?(:close)
      nil
    end
  end
end
