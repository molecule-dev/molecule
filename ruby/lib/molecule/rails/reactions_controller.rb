# frozen_string_literal: true

require_relative 'resource_controller'

module Molecule
  # Use a body field for additions and a query parameter for selective removal.
  class ReactionsController < ResourceController
    before_action :authorize_read, only: %i[index destroy]

    def index
      render json: database.reactions.summary(*target, @user&.id)
    end

    def create
      body = request.request_parameters
      error = issue(body)
      return invalid(error) if error

      row = database.reactions.add(*target, @user.id, body['type'])
      return not_found unless row

      render json: row.public_fields, status: :created
    end

    def destroy
      database.reactions.remove(*target, @user.id, request.query_parameters['type'])
      head :no_content
    end

    private

    def public_read? = action_name == 'index'
    def target = [params[:resource_type], params[:resource_id]]
    def not_found = resource_error('resource.error.notFound', 'Not found.', 404)

    def authorize_read
      not_found unless ResourceAccess.allowed?(*target, :read, @user&.id)
    end

    def issue(body)
      value = body['type']
      return "Invalid input: expected string, received #{received(body)}" unless value.is_a?(String)
      return 'Too small: expected string to have >=1 characters' if value.empty?
      return 'Too big: expected string to have <=50 characters' if value.encode('UTF-16LE').bytesize > 100

      nil
    end

    def received(body)
      return 'undefined' unless body.key?('type')

      case body['type']
      when nil then 'null'
      when Numeric then 'number'
      when Array then 'array'
      when Hash then 'object'
      else 'boolean'
      end
    end

    def invalid(error)
      render json: { error: "type: #{error}", errorKey: 'reaction.error.validationFailed' }, status: :bad_request
    end
  end
end
