# frozen_string_literal: true

require_relative '../providers/passwords'
require_relative 'account_validation'
require_relative 'user_extensions'
require_relative 'factor_login'
require_relative 'login_credentials'

module Molecule
  # Account operations are restricted to the authenticated session owner.
  class UsersController < BaseController
    include AccountValidation
    include FactorLogin
    include LoginCredentials

    rescue_from Passwords::TooLong do
      fail_with('passwordTooLong', maximum: 72)
    end

    skip_before_action :authenticate, only: %i[create login]
    before_action :check_owner, only: %i[show update password destroy]
    before_action :limit_attempts, only: %i[create login password]
    before_action :reject_nested_credentials, only: :login
    before_action :limit_email_change, only: :update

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
      user = find_user
      method = login_method(user)
      return fail_with('invalidCredentials', 403) unless method

      check_factor(user)
      return if performed?
      return fail_with('invalidCredentials', 403) if method == :reset && !consume_reset?(user)

      issue_session(user, 200)
    end

    def show
      body = { props: @user.profile, user: @user.profile }
      body[:accessToken] = @bearer if @bearer
      render json: body
    end

    def update
      attrs, err = UserUpdateHelpers.extract_patch(request.request_parameters, @user, passwords)
      return fail_with(err[0], err[1]) if err

      @user.update!(attrs)
      render json: { props: @user.profile }
    rescue ActiveRecord::RecordNotUnique
      taken = attrs[:username] && database.users.exists?(username: attrs[:username])
      fail_with(taken ? 'usernameUnavailable' : 'emailAlreadyRegistered', 403)
    end

    def password
      validate_password(params[:newPassword], 'newPasswordRequired')
      return if performed?

      @user.with_lock { change_password }
    end

    def logout
      device_service.delete(@device.id)
      clear_session
      render json: { success: true }
    end

    def destroy
      deleted_id = @user.id
      @user.with_lock do
        device_service.delete_by_user_id(deleted_id)
        @user.destroy!
      end
      clear_session
      render json: { props: { id: deleted_id } }
    end

    private

    def passwords = Bond.require(:password)
    def email = params[:email].to_s.strip.downcase.presence
    def username = params[:username].to_s.strip[0, 255].presence || email

    def check_owner
      fail_with('unauthorized', 403) unless [@user.id, 'me'].include?(params[:id])
    end

    def find_user(body = request.request_parameters)
      username = body['username']
      return database.users.find_by(username:) if username.is_a?(String) && !username.empty?

      address = body['email']
      database.users.find_by(email: address.strip.downcase) if address.is_a?(String) && address.present?
    end

    def change_password
      if @user.password_digest.present?
        current = params[:currentPassword]
        return fail_with('currentPasswordRequired') if current.blank?
        return fail_with('currentPasswordIncorrect', 403) unless passwords.matches?(@user.password_digest, current.to_s)
      end

      save_password
    end

    def save_password
      @user.update!(password_digest: passwords.hash_password(params[:newPassword]), reset_digest: nil,
                    reset_sent_at: nil)
      device_service.delete_others_by_user_id(@user.id, @device.id)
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
