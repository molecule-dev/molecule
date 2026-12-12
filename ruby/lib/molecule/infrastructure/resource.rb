# frozen_string_literal: true

require_relative '../locales'
require_relative '../i18n'
require_relative '../validation'
require_relative 'resource_schema'
require_relative 'resource_routes'
require_relative 'resource_handlers'

module Molecule
  module Infrastructure
    # Ruby implementation of @molecule/api-resource: CRUD factories, request adapters,
    # route helpers, tagged error responses, per-route rate limiting, and schema helpers.
    module Resource
      DEFAULT_MAX_LIST_LIMIT = RouteHelpers::DEFAULT_MAX_LIST_LIMIT
      I18N_REGISTERED = true

      class << self
        def i18n_registered = I18N_REGISTERED
        def schema = Schema
        def utilities = Validation
        def query_schema = Schema.query_schema
        def id_param_schema = Schema.id_param_schema
        def base_props_schema = Schema.base_props_schema

        def create(name:, table_name:, schema:) = Handlers.create(name:, table_name:, schema:)
        def read(table_name:, **rest) = Handlers.read(table_name:, **rest)
        def query(table_name:, **rest) = Handlers.query(table_name:, **rest)
        def update(name:, table_name:, schema:) = Handlers.update(name:, table_name:, schema:)
        def del(name:, table_name:, **rest) = Handlers.del(name:, table_name:, **rest)

        def adapt_handler(handler, **) = Handlers.adapt_handler(handler, **)
        def create_request_handler(handler, **) = Handlers.create_request_handler(handler, **)

        def get_user_id(res) = RouteHelpers.get_user_id(res)
        def require_user(res) = RouteHelpers.require_user(res)
        def authenticate_resource_route = RouteHelpers.authenticate_resource_route
        def get_param_id(req, name = 'id') = RouteHelpers.get_param_id(req, name)
        def query_string(value) = RouteHelpers.query_string(value)
        def query_limit(value, max = DEFAULT_MAX_LIST_LIMIT) = RouteHelpers.query_limit(value, max)
        def query_offset(value) = RouteHelpers.query_offset(value)

        def send_error(res, status, key, fallback) = RouteHelpers.send_error(res, status, key, fallback)
        def send_unauthorized(res) = RouteHelpers.send_unauthorized(res)

        def send_not_found(res, key = 'resource.error.notFound', fallback = 'Not found.')
          RouteHelpers.send_not_found(res, key, fallback)
        end

        def send_forbidden(res, key = 'resource.error.forbidden', fallback = 'Forbidden.')
          RouteHelpers.send_forbidden(res, key, fallback)
        end

        def send_validation_error(res, key, issues) = RouteHelpers.send_validation_error(res, key, issues)

        def send_server_error(res, key, message, error, context = nil)
          RouteHelpers.send_server_error(res, key, message, error, context)
        end

        def respond_error(res, error, fallback) = RouteHelpers.respond_error(res, error, fallback)

        def rate_limit_resource_route(scope, actor = nil, limits = nil)
          RouteRateLimiter.new(scope, actor, limits)
        end
      end
    end
  end
end
