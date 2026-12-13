# frozen_string_literal: true

require 'securerandom'

module Molecule
  module Providers
    module Permissions
      # Keep the application role metadata independent of the authorization engine.
      class Catalog
        def initialize
          @lock = Mutex.new
          @counter = 0
          @roles = {}
        end

        def create_role(role)
          @lock.synchronize do
            permissions = role.fetch(:permissions).map { |rule| permission(rule) }
            install(role.fetch(:name), permissions)
            id = "role-#{@counter += 1}"
            @roles[id] = role.slice(:name, :description).merge(id:, permissions:)
            copy(@roles[id])
          end
        end

        def delete_role(id)
          @lock.synchronize do
            cleanup(@roles[id][:name]) if @roles.key?(id)
            @roles.delete(id)
          end
          nil
        end

        def get_roles(subject)
          @lock.synchronize do
            roles_for(subject).map do |name, scope|
              role = find_role(name) || { name:, id: name, permissions: [] }
              copy(role).merge(scope:).compact
            end
          end
        end

        def get_permissions(name)
          @lock.synchronize do
            role = find_role(name)
            role ? copy(role)[:permissions] : policies(name)
          end
        end

        def add_permission(name, rule)
          @lock.synchronize do
            item = permission(rule)
            install(name, [item])
            find_role(name)&.fetch(:permissions)&.push(item)
          end
          nil
        end

        def remove_permission(name, id)
          @lock.synchronize do
            rules = find_role(name)&.fetch(:permissions)
            rule = rules&.find { |entry| entry[:id] == id }
            if rule
              uninstall(name, rule)
              rules.delete_if { |entry| entry[:id] == id }
            end
          end
          nil
        end

        private

        def find_role(name) = @roles.values.find { |row| row[:name] == name }
        def policies(_name) = []
        def install(_name, _rules) = nil
        def uninstall(_name, _rule) = nil

        def copy(role)
          role.merge(permissions: role.fetch(:permissions).map { |item| duplicate(item) })
        end

        def duplicate(item)
          item[:conditions] ? item.merge(conditions: item[:conditions].dup) : item.dup
        end

        def permission(rule)
          item = duplicate(rule)
          return item unless item[:id].to_s.empty?

          suffix = SecureRandom.random_number(36**6).to_s(36).rjust(6, '0')
          item.merge(id: "perm-#{(Time.now.to_r * 1000).to_i}-#{suffix}")
        end
      end
    end
  end
end
