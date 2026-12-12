# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-oauth-client.
  module OauthClient
    extend Core

    bond_type 'oauth-client',
              error: "OAuth client provider not configured. Bond one first using bond('oauth-client', provider)."

    def self.get_authorization_url(config, options = nil)
      provider.get_authorization_url(config, options)
    end

    def self.get_token(config, code, options = nil)
      provider.get_token(config, code, options)
    end

    def self.refresh_token(config, token)
      provider.refresh_token(config, token)
    end

    def self.request(tokens, url, options = nil)
      provider.request(tokens, url, options)
    end

    def self.revoke_token(config, token)
      provider.revoke_token(config, token)
    end
  end
end
