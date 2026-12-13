# frozen_string_literal: true

require_relative 'resource_controller'
require_relative 'address_input'

module Molecule
  # Restrict both default selection and CRUD to the session owner's address book.
  class AddressesController < ResourceController
    ERRORS = { 'create' => %w[createFailed create], 'index' => %w[listFailed list],
               'show' => %w[readFailed read], 'update' => %w[updateFailed update],
               'destroy' => %w[deleteFailed delete], 'set_default' => ['setDefaultFailed', 'set default'] }.freeze
    rescue_from ActiveRecord::ActiveRecordError, with: :address_error
    before_action :parse_address, only: %i[create update set_default]

    def index
      render json: { data: addresses.list(@user.id) }
    end

    def create
      render json: addresses.write(@user, nil, @values).public_fields, status: 201
    end

    def show
      record = selected
      record ? render(json: record.public_fields) : missing
    end

    def update
      record = addresses.write(@user, params[:id], @values)
      record ? render(json: record.public_fields) : missing
    end

    def set_default
      key = addresses::FLAGS.fetch(@values.fetch('kind'))
      addresses.write(@user, params[:id], key => true) ? head(:no_content) : missing
    end

    def destroy
      selected&.destroy! ? head(:no_content) : missing
    end

    private

    def addresses = database.addresses
    def selected = addresses.find_by(user_id: @user.id, id: params[:id])
    def missing = resource_error('address.error.notFound', 'Address not found', 404)

    def parse_address
      input = AddressInput.new(request.request_parameters)
      @values = input.parse(action_name)
      return if input.errors.empty?

      error = input.errors.map { |issue| "#{issue[:field]}: #{issue[:message]}" }.join(', ')
      render json: { error:, errorKey: 'address.error.validationFailed' }, status: 400
    end

    def address_error
      key, operation = ERRORS.fetch(action_name)
      noun = action_name == 'index' ? 'addresses' : 'address'
      resource_error("address.error.#{key}", "Failed to #{operation} #{noun}", 500)
    end
  end
end
