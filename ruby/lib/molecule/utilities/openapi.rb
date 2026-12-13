# frozen_string_literal: true

require_relative 'openapi/builder'
require_relative 'openapi/handler'
require_relative 'openapi/utilities'
require_relative 'openapi/validator'

module Molecule
  module Utilities
    # OpenAPI 3.1 document builder, request validator, and JSON endpoint handler.
    module OpenApi
      module_function

      def zod_schema?(value) = Utilities.zod_schema?(value)
      def json_schema?(value) = Utilities.json_schema?(value)
      def resolve_ref(root, ref) = Utilities.resolve_ref(root, ref)
      def normalize_path(path) = Utilities.normalize_path(path)
      def zod_to_json_schema(schema) = Utilities.zod_to_json_schema(schema)
      def define_open_api(spec) = Builder.define_open_api(spec)
      def add_route_to_doc(doc, route, operation) = Builder.add_route_to_doc(doc, route, operation)
      def route_to_operation(route) = OperationBuilder.route_to_operation(route)
      def attach_operation_source(operation, source) = Validator.attach_operation_source(operation, source)
      def get_operation_source(operation) = Validator.get_operation_source(operation)
      def annotate_operation(route, operation, root = nil) = Validator.annotate_operation(route, operation, root)
      def validate_request(operation, payload) = Validator.validate_request(operation, payload)

      def create_open_api_handler(doc, **options)
        ctype = options[:content_type] || options[:contentType] || Handler::DEFAULT_CONTENT_TYPE
        Handler.new(doc, pretty: options.fetch(:pretty, false), content_type: ctype)
      end
    end
  end
end
