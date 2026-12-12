# frozen_string_literal: true

require_relative 'resource_controller'
require_relative 'task_input'

module Molecule
  # Task routes validate before resolving the signed-in owner.
  class TasksController < ResourceController
    def index
      render json: database.tasks.list(@user.id, @input.data)
    end

    def create
      render json: owned.create!(@input.data).public_fields, status: :created
    end

    def show
      task = selected
      task ? render(json: task.public_fields) : missing
    end

    def update
      task = selected
      task ? render(json: task.apply(@input.data)) : missing
    end

    def destroy
      selected&.destroy! ? head(:no_content) : missing
    end

    def reorder
      render json: { updated: database.tasks.reposition(@user.id, @input.data.fetch('tasks')) }
    end

    private

    def owned = database.tasks.where(owner_id: @user.id)
    def selected = owned.find_by(id: request.path_parameters[:id])

    def authenticate
      validate_input
      return if performed?

      super
    end

    def unauthorized_resource
      render json: { error: Molecule::I18n.t('resource.error.unauthorized', default: 'Unauthorized.') }, status: 401
    end

    def raw_values = action_name == 'index' ? request.query_parameters : request.request_parameters

    def validate_input
      @input = TaskInput.new(raw_values)
      case action_name
      when 'index' then @input.query
      when 'create', 'update' then @input.write(create: action_name == 'create')
      when 'reorder' then @input.reorder
      end
      return if @input.errors.empty?

      error = Molecule::I18n.t('validation.failed', default: 'Validation failed')
      render json: { error:, errors: @input.errors }, status: 400
    end

    def missing
      render json: { error: Molecule::I18n.t('task.notFound', default: 'Task not found') }, status: 404
    end
  end
end
