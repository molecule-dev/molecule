# frozen_string_literal: true

require_relative '../providers/passwords'
require_relative 'account_validation'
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
      current = params[:currentPassword]
      return fail_with('currentPasswordRequired') if current.blank?
      return fail_with('currentPasswordIncorrect', 403) unless passwords.matches?(@user.password_digest, current.to_s)

      save_password
    end

    def save_password
      @user.update!(password_digest: passwords.hash_password(params[:newPassword]), reset_digest: nil,
                    reset_sent_at: nil)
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
