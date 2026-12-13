# frozen_string_literal: true

require_relative 'factor_credentials'

module Molecule
  # The JSON action is distinct from the Rails route action.
  class FactorController < BaseController
    before_action :authorize_setup

    def verify
      operation = request.request_parameters['action']
      case operation
      when 'setup' then render json: FactorCredentials.new(@user).setup
      when 'enable', 'disable' then change_factor(operation)
      else fail_with('invalidAction')
      end
    rescue StandardError
      fail_with('twoFactorOperationFailed', 500)
    end

    private

    def authorize_setup
      return fail_with('unauthorized', 403) unless @user.id == params[:id]
      return fail_with('twoFactorNotAvailable', 500) unless Bond.bonded?('two-factor')

      enforce_limits('2fa', [@user.id], 5)
    end

    def change_factor(operation)
      token = request.request_parameters['token']
      return fail_with('tokenRequired') unless token.is_a?(String) && !token.empty?

      verify_change(operation, token)
    end

    def verify_change(operation, token)
      return fail_with('noPendingTwoFactorSetup') if operation == 'enable' && !@user.pending_factor
      return fail_with('twoFactorNotEnabled') if operation == 'disable' && !@user.active_factor
      return fail_with('invalidToken', 403) unless FactorCredentials.new(@user).consume?(token, operation)

      render json: { twoFactorEnabled: operation == 'enable' }
    end
  end
end
