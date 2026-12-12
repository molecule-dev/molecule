# frozen_string_literal: true

require_relative 'bond'

module Molecule
  # The OAuth core is a type-only npm package. Keep server names independent of application account IDs.
  module OAuth
    USER_FIELDS = { username: String, name: String, bio: String, avatar: String, email: String,
                    emailVerified: [TrueClass, FalseClass], oauthServer: String, oauthId: String,
                    oauthData: Hash }.freeze
    REQUIRED = %i[username oauthServer oauthId oauthData].freeze

    def self.register(provider)
      raise ArgumentError, 'Missing OAuth verifier' unless provider.respond_to?(:verify)

      Bond.bond(:oauth, provider.server_name, provider)
    end

    def self.authorize(server, **)
      provider = Bond.require(:oauth, server)
      provider.get_authorize_url(**) if provider.respond_to?(:get_authorize_url)
    end

    def self.verify(server, code, verifier = nil, redirect_uri = nil)
      profile = Bond.require(:oauth, server).verify(code, verifier, redirect_uri)
      return if profile.nil?
      raise TypeError, 'Invalid OAuth user profile' unless valid?(profile) && profile[:oauthServer] == server

      profile
    end

    def self.valid?(profile)
      return false unless profile.is_a?(Hash) && (REQUIRED - profile.keys).empty?

      USER_FIELDS.all? do |key, type|
        !profile.key?(key) || Array(type).any? { |klass| profile[key].is_a?(klass) }
      end
    end
  end
end
