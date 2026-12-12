# frozen_string_literal: true

module Molecule
  # Authenticator keys are bound to an account and encrypted with a dedicated application key.
  class FactorCredentials
    def initialize(user)
      @user = user
      @provider = Bond.require('two-factor')
      key = Rails.application.key_generator.generate_key('molecule/totp/v1', 32)
      @cipher = ActiveSupport::MessageEncryptor.new(key, cipher: 'aes-256-gcm', serializer: JSON)
    end

    def setup
      secret = @provider.generate_secret
      urls = @provider.get_urls(username: @user.username || @user.id, secret: secret,
                                service: ENV.fetch('APP_NAME', 'App'))
      @user.update!(pending_factor: @cipher.encrypt_and_sign(secret, purpose: @user.id))
      urls.merge(secret: secret)
    end

    def consume?(token, action)
      encrypted = action == 'enable' ? @user.pending_factor : @user.active_factor
      secret = @cipher.decrypt_and_verify(encrypted, purpose: @user.id)
      result = @provider.verify(secret: secret, token: token, afterTimeStep: @user.factor_step)
      return false unless result[:valid]

      update?(action, result[:timeStep])
    end

    private

    def update?(action, step)
      expected = @user.attributes.slice('id', 'factor_step', 'active_factor', 'pending_factor')
      values = { factor_step: step || @user.factor_step }
      if action != 'login'
        enable = action == 'enable'
        values.merge!(pending_factor: nil, active_factor: enable ? @user.pending_factor : nil,
                      two_factor_enabled: enable, updated_at: Time.current)
      end
      @user.class.where(expected).update_all(values) == 1
    end
  end
end
