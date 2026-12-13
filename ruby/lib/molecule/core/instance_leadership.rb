# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Operations for the optional instance-leadership service.
  module InstanceLeadership
    extend Core

    bond_type 'instance-leadership', required: false,
                                     error: 'No instance-leadership provider set. Bond one ' \
                                            '(e.g. @molecule/api-instance-leadership-postgresql) at startup.'

    def self.leader?
      provider? && provider.leader?
    end

    def self.leadership_state
      provider? ? provider.state : 'follower'
    end

    def self.acquire_leadership(options)
      provider.acquire(options)
      nil
    end

    def self.release_leadership
      provider.release if provider?
      nil
    end
  end
end
