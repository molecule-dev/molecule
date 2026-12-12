# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-permissions.
  module Permissions
    extend Core

    bond_type 'permissions',
              error: "Permissions provider not configured. Bond one first using bond('permissions', provider)."

    def self.can(subject, action, resource, context = nil)
      provider.can(subject, action, resource, context)
    end

    def self.assign(subject, role, scope = nil)
      provider.assign(subject, role, scope)
    end

    def self.revoke(subject, role, scope = nil)
      provider.revoke(subject, role, scope)
    end

    def self.get_roles(subject)
      provider.get_roles(subject)
    end

    def self.create_role(role)
      provider.create_role(role)
    end

    def self.delete_role(role_id)
      provider.delete_role(role_id)
    end

    def self.get_permissions(role)
      provider.get_permissions(role)
    end

    def self.add_permission(role, permission)
      provider.add_permission(role, permission)
    end

    def self.remove_permission(role, permission_id)
      provider.remove_permission(role, permission_id)
    end
  end
end
