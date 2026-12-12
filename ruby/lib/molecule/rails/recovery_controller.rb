# frozen_string_literal: true

require 'digest'
require_relative 'recovery_email'

module Molecule
  # Only the emailed token is usable. Store its digest and consume it in the password transaction.
  class RecoveryController < BaseController
    include AccountValidation

    skip_before_action :authenticate
    before_action :limit_attempts

    def forgot
      address = params[:email]
      return fail_with('emailRequired') if !address || address == ''
      return fail_with('passwordResetUnavailable', 501) unless Bond.bonded?(:email)

      user = account(address)
      issue_token(user, address) if user
      render json: { success: true }
    rescue ActiveRecord::ActiveRecordError
      fail_with('failedToProcessPasswordReset', 500)
    end

    def reset
      token = params[:token]
      return fail_with('tokenRequired') unless token.is_a?(String) && !token.empty?

      validate_password(params[:password], 'newPasswordRequired')
      return if performed?

      consume_token(Digest::SHA256.hexdigest(token))
    rescue Passwords::TooLong
      fail_with('passwordTooLong', maximum: 72)
    rescue ActiveRecord::ActiveRecordError
      fail_with('failedToUpdatePassword', 500)
    end

    private

    def limit_attempts
      head :too_many_requests unless permitted_request?("auth:#{request.remote_ip}", 30)
    end

    def account(address)
      database.users.find_by(email: address.strip.downcase) if address.is_a?(String) && address.present?
    end

    def issue_token(user, address)
      token = SecureRandom.hex(32)
      user.update!(reset_digest: Digest::SHA256.hexdigest(token), reset_sent_at: Time.now.utc)
      RecoveryEmail.new(user, address, token).deliver
      track(user, 'requested')
    end

    def consume_token(digest)
      user = database.users.find_by(reset_digest: digest)
      return fail_with('invalidToken', 401) unless usable?(user, digest)

      password = Bond.require(:password).hash_password(params[:password])
      return fail_with('invalidToken', 401) unless replace_password(user, digest, password)

      track(user, 'completed')
      render json: { success: true }
    end

    def usable?(user, digest)
      user&.reset_sent_at && (Time.now - user.reset_sent_at).between?(0, 3600) &&
        ActiveSupport::SecurityUtils.secure_compare(user.reset_digest, digest)
    end

    def matching_user(user, digest)
      database.users.where(id: user.id, reset_digest: digest, reset_sent_at: 1.hour.ago..Time.current)
    end

    def replace_password(user, digest, password)
      database.users.transaction do
        valid = matching_user(user, digest)
        values = { password_digest: password, reset_digest: nil, reset_sent_at: nil, updated_at: Time.current }
        next false unless valid.update_all(values) == 1

        database.devices.where(user_id: user.id).delete_all
        true
      end
    end

    def track(user, action)
      Bond.get(:analytics)&.track(name: "user.password_reset_#{action}", userId: user.id)
    rescue StandardError
      nil
    end
  end
end
