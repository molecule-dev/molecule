# frozen_string_literal: true

module Molecule
  # Shared validation for new accounts and password changes.
  module AccountValidation
    private

    def validate_signup
      return fail_with('bodyNestedUnderUser') if request.request_parameters['user'].is_a?(Hash)
      return fail_with('usernameRequired') unless username

      validate_identifiers
      validate_password(params[:password], 'passwordRequired') unless performed?
    end

    def validate_identifiers
      if params[:username].present? && !username.match?(/\A[A-Za-z0-9][A-Za-z0-9_.-]*\z/)
        return fail_with('usernameInvalid')
      end

      fail_with('emailInvalid') if email && !email.match?(/\A[^\s@]+@[^\s@]+\.[^\s@]+\z/)
    end

    def validate_password(value, required)
      return fail_with(required) unless value.is_a?(String) && !value.empty?

      length = value.encode('UTF-16LE').bytesize.div(2)
      return fail_with('passwordTooShort') if length < 8

      fail_with('passwordTooLong') if length > 1024
    end
  end
end
