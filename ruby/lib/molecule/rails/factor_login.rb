# frozen_string_literal: true

require_relative 'factor_credentials'

module Molecule
  # Never issue a session when a configured factor is unavailable.
  module FactorLogin
    private

    def valid_factor?(user, token)
      token.is_a?(String) && FactorCredentials.new(user).consume?(token, 'login')
    end

    def check_factor(user)
      return unless user.two_factor_enabled
      return fail_with('twoFactorVerificationUnavailable', 500) unless user.active_factor

      token = request.request_parameters['twoFactorToken']
      return render json: { twoFactorRequired: true }, status: 206 if token.nil? || token == ''

      valid = valid_factor?(user, token)
      fail_with('invalidTwoFactorToken', 403) unless valid
    rescue StandardError
      fail_with('twoFactorVerificationUnavailable', 500)
    end
  end
end
