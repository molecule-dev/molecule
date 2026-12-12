# frozen_string_literal: true

require_relative 'catalog'

module Molecule
  module Providers
    module Permissions
      # Scoped role assignments and exact attribute matching with optional wildcards.
      class Custom < Catalog
        def initialize(wildcards: true)
          super()
          @wildcards = wildcards
          @assignments = {}
        end

        def assign(subject, role, scope = nil)
          @lock.synchronize do
            rows = (@assignments[subject] ||= [])
            rows << [role, scope] unless rows.include?([role, scope])
          end
          nil
        end

        def revoke(subject, role, scope = nil)
          @lock.synchronize do
            rows = roles_for(subject)
            rows.delete([role, scope])
            @assignments.delete(subject) if rows.empty?
          end
          nil
        end

        def can(subject, action, resource, context = nil)
          @lock.synchronize do
            roles_for(subject).any? do |name, scope|
              next false unless scope.nil? || context&.fetch(:scope, nil) == scope

              grants?(find_role(name), action, resource, context)
            end
          end
        end

        private

        def roles_for(subject) = @assignments.fetch(subject, [])

        def cleanup(name)
          @assignments.delete_if do |_, rows|
            rows.delete_if { |role, _| name == role }
            rows.empty?
          end
        end

        def matches?(pattern, value) = (@wildcards && pattern == '*') || value == pattern

        def grants?(role, action, resource, context)
          return false unless role

          role[:permissions].any? do |item|
            matches?(item[:action], action) && matches?(item[:resource], resource) &&
              satisfies?(item[:conditions], context)
          end
        end

        def satisfies?(conditions, context)
          return true unless conditions

          conditions.all? do |key, expected|
            context&.key?(key) && equal_value?(expected, context[key])
          end
        end

        def equal_value?(expected, value)
          return expected.equal?(value) if expected.is_a?(Hash) || expected.is_a?(Array)

          expected == value
        end
      end
    end
  end
end
