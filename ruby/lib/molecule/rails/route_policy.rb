# frozen_string_literal: true

module Molecule
  # Generated applications expose only resources selected for injection.
  # A manually mounted engine can omit this bond to use all installed controllers.
  class RoutePolicy
    PREFIX = '@molecule/api-resource-'
    USER_CONTROLLERS = %w[users factor recovery].freeze

    def initialize(packages)
      @resources = packages.filter_map { |name| name.delete_prefix(PREFIX) if name.start_with?(PREFIX) }.to_set.freeze
    end

    def allow?(controller)
      name = USER_CONTROLLERS.include?(controller) ? 'user' : controller.singularize.tr('_', '-')
      @resources.include?(name)
    end
  end
end
