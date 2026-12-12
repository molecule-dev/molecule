# frozen_string_literal: true

require 'bcrypt'
require 'digest'

module Molecule
  # Hash a fixed-size digest so bcrypt never truncates the end of long passwords.
  class Passwords
    def hash_password(value)
      BCrypt::Password.create(Digest::SHA256.hexdigest(value)).to_s
    end

    def matches?(digest, value)
      digest ||= (@dummy ||= hash_password(SecureRandom.hex(32)))
      BCrypt::Password.new(digest) == Digest::SHA256.hexdigest(value)
    end
  end

  # Account operations are restricted to the authenticated session owner.
  class UsersController < BaseController
    skip_before_action :authenticate, only: %i[create login]
    before_action :check_owner, only: %i[show update password destroy]
    before_action :limit_attempts, only: %i[create login password]

    def create
      validate_signup
      return if performed?

      issue_session(create_user, 201)
    rescue ActiveRecord::RecordNotUnique
      conflict = database.users.exists?(username:) ? 'usernameUnavailable' : 'emailAlreadyRegistered'
      fail_with(conflict, 403)
    end

    def create_user
      database.users.create!(username:, email:, name: params[:name].to_s[0, 255],
                             password_digest: passwords.hash_password(params[:password]))
    end
    private :create_user

    def login
      identifier = params[:email].presence || params[:username]
      user = find_user(identifier.to_s.strip)
      valid = passwords.matches?(user&.password_digest, params[:password].to_s)
      return fail_with('invalidCredentials', 403) unless valid && user

      issue_session(user, 200)
    end

    def show
      body = { props: @user.profile, user: @user.profile }
      body[:accessToken] = @bearer if @bearer
      render json: body
    end

    def update
      @user.update!(name: params[:name].to_s[0, 255]) if params.key?(:name)
      render json: { props: @user.profile }
    end

    def password
      validate_password(params[:newPassword], 'newPasswordRequired')
      return if performed?

      @user.with_lock do
        change_password
      end
    end

    def logout
      @device.destroy!
      clear_session
      render json: { success: true }
    end

    def destroy
      @user.with_lock do
        database.devices.where(user_id: @user.id).delete_all
        @user.destroy!
      end
      clear_session
      head :no_content
    end

    private

    def passwords = Bond.require(:password)
    def email = params[:email].to_s.strip.downcase.presence
    def username = params[:username].to_s.strip[0, 255].presence || email

    def limit_attempts
      count = Bond.require(:limiter).increment("auth:#{request.remote_ip}", 1, expires_in: 60)
      head :too_many_requests if count > 30
    end

    def check_owner
      fail_with('unauthorized', 403) unless [@user.id, 'me'].include?(params[:id])
    end

    def find_user(identifier)
      return if identifier.empty?

      database.users.find_by(email: identifier.downcase) || database.users.find_by(username: identifier)
    end

    def validate_signup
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
      return fail_with('passwordTooShort') if value.length < 8

      fail_with('passwordTooLong') if value.length > 1024
    end

    def change_password
      current = params[:currentPassword]
      return fail_with('currentPasswordRequired') if current.blank?
      return fail_with('currentPasswordIncorrect', 403) unless passwords.matches?(@user.password_digest, current.to_s)

      save_password
    end

    def save_password
      @user.update!(password_digest: passwords.hash_password(params[:newPassword]))
      database.devices.where(user_id: @user.id).where.not(id: @device.id).delete_all
      render json: { success: true }
    end

    def clear_session
      %w[token sessionId mol_auth __Host-token __Host-sessionId].each do |name|
        response.delete_cookie(name, cookie_options)
      end
      response.delete_header('Authorization')
    end
  end
end
