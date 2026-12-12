# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-multi-tenancy.
  module MultiTenancy
    extend Core

    bond_type 'multi-tenancy',
              error: "Multi-tenancy provider not configured. Bond one first using bond('multi-tenancy', provider)."

    def self.select_tenant(tenant_id)
      provider.set_tenant(tenant_id)
      nil
    end

    def self.tenant
      provider.get_tenant
    end

    def self.create_tenant(tenant)
      provider.create_tenant(tenant)
    end

    def self.delete_tenant(tenant_id)
      provider.delete_tenant(tenant_id)
    end

    def self.list_tenants
      provider.list_tenants
    end

    def self.tenant_middleware
      provider.get_tenant_middleware
    end
  end
end
