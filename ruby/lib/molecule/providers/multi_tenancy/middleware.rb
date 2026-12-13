# frozen_string_literal: true

module Molecule
  module Providers
    module MultiTenancy
      # Request-scoped tenant resolution middleware with secure-by-default header authorization.
      class Middleware
        def initialize(store, config)
          @store = store
          @header = config.fetch(:tenant_header)
          @default_tenant_id = config[:default_tenant_id]
          @resolver = config[:resolve_authorized_tenant_ids]
          @allow_unauthorized = config.fetch(:allow_unauthorized_tenant_header, false)
        end

        def call(req, res, next_fn)
          header_id = extract_header(req)
          return handle_missing_header(res, next_fn) if header_id.nil? || header_id.empty?
          return refuse_unconfigured(res) if !@resolver && !@allow_unauthorized

          authorize_and_activate(header_id, req, res, next_fn)
        end

        private

        def extract_header(req)
          headers = req.respond_to?(:headers) ? req.headers : (req[:headers] || req['headers'] || {})
          raw = lookup_header(headers, @header.downcase)
          raw.is_a?(Array) ? raw.first : raw
        end

        def lookup_header(headers, target)
          headers.each do |key, value|
            return value if key.to_s.downcase == target
          end
          nil
        end

        def handle_missing_header(res, next_fn)
          if @default_tenant_id && !@default_tenant_id.empty?
            Schema.run_with_tenant(@default_tenant_id) { next_fn.call }
            return
          end

          respond_error(res, 400, "Missing required header: #{@header}")
        end

        def refuse_unconfigured(res)
          respond_error(
            res,
            403,
            "Tenant header '#{@header}' cannot be honored: no tenant authorization is configured."
          )
        end

        def authorize_and_activate(header_id, req, res, next_fn)
          return unless authorized?(header_id, req, res, next_fn)
          return unless active_tenant?(header_id, res)

          Schema.run_with_tenant(header_id) { next_fn.call }
        end

        def authorized?(header_id, req, res, next_fn)
          return true unless @resolver

          allowed = resolve_allowed(req, next_fn)
          return false if allowed.nil?
          return true if allowed.include?(header_id)

          respond_error(res, 403, "Not authorized for tenant: #{header_id}")
          false
        end

        def resolve_allowed(req, next_fn)
          to_tenant_id_list(@resolver.call(req))
        rescue StandardError => e
          next_fn.call(e)
          nil
        end

        def active_tenant?(header_id, res)
          tenant = @store[header_id]
          return reject_tenant?(res, 404, "Tenant not found: #{header_id}") unless tenant
          return reject_tenant?(res, 403, "Tenant is not active: #{header_id}") unless tenant[:status] == 'active'

          true
        end

        def reject_tenant?(res, code, message)
          respond_error(res, code, message)
          false
        end

        def respond_error(res, code, message)
          res.status(code).json({ error: message })
        end

        def to_tenant_id_list(result)
          return [] if result.nil?

          result.is_a?(Array) ? result : [result]
        end
      end
    end
  end
end
