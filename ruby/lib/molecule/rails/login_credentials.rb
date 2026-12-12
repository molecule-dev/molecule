# frozen_string_literal: true

module Molecule
  # The reset token survives a two-factor challenge and is used only on the final sign-in.
  module LoginCredentials
    private

    def reject_nested_credentials
      body = request.request_parameters
      return if %w[username email password passwordResetToken].any? { |key| body.key?(key) }

      envelope = body.find { |_, value| credentials?(value) }&.first
      return unless envelope

      key = 'user.error.credentialsNested'
      message = BaseController::MESSAGES.fetch(key).gsub('{{envelope}}') { JSON.generate(envelope) }
      render json: { error: message, errorKey: key }, status: 400
    end

    def credentials?(value)
      value.is_a?(Hash) && %w[username email].any? { |key| value[key].is_a?(String) } &&
        %w[password passwordResetToken].any? { |key| value[key].is_a?(String) }
    end

    def login_method(user)
      body = request.request_parameters
      password = body['password']
      if password.is_a?(String) && !password.empty? && passwords.matches?(user&.password_digest, password) && user
        return :password
      end
      return :reset if reset_valid?(user, body['passwordResetToken'])

      nil
    end

    def reset_valid?(user, token)
      return false unless user&.reset_sent_at && user.reset_digest && token.is_a?(String) && !token.empty?

      (Time.now - user.reset_sent_at).between?(0, 3600) &&
        ActiveSupport::SecurityUtils.secure_compare(user.reset_digest, Digest::SHA256.hexdigest(token))
    end

    def consume_reset?(user)
      valid = database.users.where(id: user.id, reset_digest: user.reset_digest,
                                   reset_sent_at: 1.hour.ago..Time.current)
      valid.update_all(reset_digest: nil, reset_sent_at: nil) == 1
    end
  end
end
