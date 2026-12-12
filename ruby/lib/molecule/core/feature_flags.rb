# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-feature-flags.
  module FeatureFlags
    extend Core

    bond_type 'feature-flags',
              error: "Feature flag provider not configured. Bond one first using bond('feature-flags', provider)."

    def self.enabled?(flag, context = nil)
      provider.enabled?(flag, context)
    end

    def self.get_flag(flag)
      provider.get_flag(flag)
    end

    def self.save_flag(flag)
      provider.set_flag(flag)
    end

    def self.all_flags
      provider.get_all_flags
    end

    def self.delete_flag(flag)
      provider.delete_flag(flag)
    end

    def self.evaluate_for_user(user_id, flags = nil)
      provider.evaluate_for_user(user_id, flags)
    end
  end
end
