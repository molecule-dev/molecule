# frozen_string_literal: true

require 'securerandom'
require_relative 'middleware'

module Molecule
  module Providers
    module MultiTenancy
      # Request-scoped tenant context tracker and in-process tenant registry.
      class Schema
        CONTEXT_KEY = :molecule_multi_tenancy_context
        DEFAULT_TENANT_HEADER = 'x-tenant-id'
        OUTSIDE_SCOPE_ERROR = 'setTenant() called outside of a tenant request scope. Tenant context ' \
                              'is request-scoped (AsyncLocalStorage) to prevent cross-request tenant ' \
                              'bleed — call it inside getTenantMiddleware() or runWithTenant().'

        def self.run_with_tenant(tenant_id)
          previous = Thread.current[CONTEXT_KEY]
          Thread.current[CONTEXT_KEY] = { tenant_id: }
          yield
        ensure
          Thread.current[CONTEXT_KEY] = previous
        end

        def initialize(**options)
          @config = normalize_config(options)
          @tenants = {}
        end

        def select_tenant(tenant_id)
          store = Thread.current[CONTEXT_KEY]
          raise OUTSIDE_SCOPE_ERROR unless store

          store[:tenant_id] = tenant_id
          nil
        end

        alias set_tenant select_tenant

        def tenant
          store = Thread.current[CONTEXT_KEY]
          store ? store[:tenant_id] : nil
        end

        alias get_tenant tenant

        def create_tenant(input)
          now = Time.now.utc
          record = build_tenant(input, now)
          @tenants[record[:id]] = record
        end

        def delete_tenant(tenant_id)
          raise "Tenant not found: #{tenant_id}" unless @tenants.key?(tenant_id)

          @tenants.delete(tenant_id)
          store = Thread.current[CONTEXT_KEY]
          store[:tenant_id] = nil if store && store[:tenant_id] == tenant_id
          nil
        end

        def list_tenants = @tenants.values

        def tenant_middleware
          middleware = Middleware.new(@tenants, @config)
          ->(req, res, next_fn) { middleware.call(req, res, next_fn) }
        end

        alias get_tenant_middleware tenant_middleware

        private

        def normalize_config(options)
          {
            tenant_header: options[:tenant_header] || options[:tenantHeader] || DEFAULT_TENANT_HEADER,
            default_tenant_id: options[:default_tenant_id] || options[:defaultTenantId],
            resolve_authorized_tenant_ids: options[:resolve_authorized_tenant_ids] ||
              options[:resolveAuthorizedTenantIds],
            allow_unauthorized_tenant_header: options.fetch(
              :allow_unauthorized_tenant_header,
              options.fetch(:allowUnauthorizedTenantHeader, false)
            )
          }
        end

        def build_tenant(input, now)
          name = input[:name] || input['name']
          metadata = input.key?(:metadata) ? input[:metadata] : input['metadata']
          record = { id: generate_id, name:, status: 'active', createdAt: now, updatedAt: now }
          record[:metadata] = metadata unless metadata.nil?
          record
        end

        def generate_id
          timestamp = (Time.now.to_f * 1000).to_i.to_s(36)
          "#{timestamp}-#{SecureRandom.alphanumeric(8).downcase}"
        end
      end
    end
  end
end
