# frozen_string_literal: true

require_relative '../bond'

module Molecule
  # Keep git adapters keyed by their intrinsic ID, independent of bond strict mode.
  module GitProvider
    @lock = Mutex.new
    @providers = {}

    def self.register(instance)
      id = instance.id
      @lock.synchronize { @providers[id] = instance }
    end

    def self.provider(id) = @lock.synchronize { @providers[id] }
    def self.provider?(id) = @lock.synchronize { @providers.key?(id) }
    def self.clear = @lock.synchronize { @providers.clear }
    def self.providers = @lock.synchronize { @providers.dup }.sort_by { |id, _| id.downcase }.map(&:last)

    def self.require_provider(id)
      provider(id) || raise(Bond::ConfigurationError, missing(id))
    end

    def self.missing(id)
      ids = @lock.synchronize { @providers.keys.sort }
      detail = ids.empty? ? 'None are wired — call registerGitProvider() in setupBonds().' : "Wired: #{ids.join(', ')}."
      %(No git provider is wired for "#{id}". #{detail})
    end
  end
end
