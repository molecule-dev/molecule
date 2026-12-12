# frozen_string_literal: true

require_relative 'resource_controller'

module Molecule
  # Use a body field for additions and a query parameter for selective removal.
  class ReactionsController < ResourceController
    DB_ERRORS = {
      'create' => ['reaction.error.createFailed', 'Failed to add reaction'],
      'destroy' => ['reaction.error.deleteFailed', 'Failed to remove reaction'],
      'index' => ['reaction.error.listFailed', 'Failed to get reactions']
    }.freeze

    rescue_from ActiveRecord::ActiveRecordError, with: :db_error
    before_action :authorize_read, only: %i[index destroy]

    def index
      render json: database.reactions.summary(*target, @user&.id)
    end

    def create
      body = request.request_parameters
      error = string_issue(body, 'type', 50)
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

    def invalid(error)
      render json: { error: "type: #{error}", errorKey: 'reaction.error.validationFailed' }, status: :bad_request
    end

    def db_error
      key, msg = DB_ERRORS.fetch(action_name, ['reaction.error.listFailed', 'Failed to get reactions'])
      resource_error(key, msg, 500)
    end
  end
end
