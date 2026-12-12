# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-external-auth.
  module ExternalAuth
    extend Core

    bond_type 'external-auth',
              error: "No 'external-auth' provider bonded. Bond one first using bond('external-auth', provider)."

    def self.verify_user_token(token)
      unless provider?
        raise Bond::ConfigurationError, 'No external-auth provider bonded — setProvider(provider) from a bond ' \
                                        'like @molecule/api-external-auth-supabase at startup.'
      end

      provider.verify_user_token(token)
    end
  end
end
