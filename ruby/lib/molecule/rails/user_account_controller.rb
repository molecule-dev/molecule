# frozen_string_literal: true

require 'securerandom'
require_relative 'base_controller'
require_relative 'user_extensions'
require_relative '../oauth'

module Molecule
  # OAuth login/authorization, plan updates, and payment verification/billing portal routes.
  class UserAccountController < BaseController
    skip_before_action :authenticate, only: %i[oauth_authorize login_oauth payment_notification]
    before_action :check_owner, only: %i[update_plan verify_payment billing_portal]

    def oauth_authorize
      provider = params[:provider].to_s
      return fail_with('badRequest', 400) if provider.empty?

      verifier = Molecule::OAuth.get(provider)
      return oauth_missing(provider, 404) unless verifier

      redirect_to_oauth(verifier, provider)
    end

    def login_oauth
      body = request.request_parameters
      server = body['server'].to_s
      code = body['code'].to_s
      return fail_with('badRequest', 400) if server.empty? || code.empty?

      verifier = Molecule::OAuth.get(server)
      return oauth_missing(server, 400) unless verifier

      complete_oauth_login(verifier, server, code, body['state'])
    end

    def update_plan
      plan_key = request.request_parameters['planKey']
      return fail_with('planKeyRequired', 400) if plan_key.nil?

      apply_plan_update(plan_key.to_s)
    end

    def verify_payment
      provider = Bond.get(:payments, params[:provider].to_s) || Bond.get(:payments)
      return fail_with('badRequest', 404) unless provider

      res = provider.verify_receipt(request.request_parameters.merge(userId: @user.id))
      render json: { props: @user.profile, verified: res }
    rescue StandardError
      fail_with('failedToUpdatePlan', 400)
    end

    def billing_portal
      provider = Bond.get(:payments, params[:provider].to_s) || Bond.get(:payments)
      return fail_with('badRequest', 404) unless provider

      url = provider.create_billing_portal_session(userId: @user.id, returnUrl: request.request_parameters['returnUrl'])
      render json: { url: }
    rescue StandardError
      fail_with('badRequest', 500)
    end

    def payment_notification
      provider = Bond.get(:payments, params[:provider].to_s) || Bond.get(:payments)
      return fail_with('badRequest', 404) unless provider

      result = provider.handle_webhook(request.raw_post, request.headers.to_h)
      render json: { received: true, result: }
    rescue StandardError
      fail_with('badRequest', 400)
    end

    private

    def check_owner
      fail_with('unauthorized', 403) unless [@user.id, 'me'].include?(params[:id])
    end

    def oauth_missing(server, status)
      msg = MESSAGES.fetch('user.error.oauthServerNotConfigured', "OAuth server '#{server}' not configured")
                    .gsub('{{server}}', server)
      render json: { error: msg, errorKey: 'user.error.oauthServerNotConfigured' }, status:
    end

    def redirect_to_oauth(verifier, provider)
      state = SecureRandom.hex(24)
      redirect_to_path = UserUpdateHelpers.sanitize_redirect_path(request.query_parameters['redirect_to'])
      origin = ENV.fetch('APP_ORIGIN', '').delete_suffix('/')
      redirect_uri = origin.empty? ? nil : "#{origin}#{redirect_to_path}"
      set_oauth_cookies(state, redirect_to_path)
      url = verifier.get_authorization_url(state:, redirect_uri:)
      return oauth_missing(provider, 503) if url.to_s.empty?

      redirect_to url, allow_other_host: true
    end

    def set_oauth_cookies(state, redirect_path)
      opts = cookie_options.merge(expires: 10.minutes.from_now)
      cookies[:oauth_state] = opts.merge(value: state)
      cookies[:oauth_redirect] = opts.merge(value: redirect_path)
    end

    def complete_oauth_login(verifier, server, code, state)
      expected = cookies[:oauth_state]
      return fail_with('oauthStateMismatch', 403) if expected.present? && state.to_s != expected

      profile = verifier.verify(code)
      return fail_with('oauthVerificationFailed', 403) unless profile

      user = find_or_provision_oauth(server, profile)
      return if performed?

      issue_session(user, 200)
    end

    def find_or_provision_oauth(server, profile)
      oauth_id = (profile[:oauthId] || profile[:id]).to_s
      database.users.find_by(oauth_server: server, oauth_id:) || create_oauth_user(server, oauth_id, profile)
    end

    def create_oauth_user(server, oauth_id, profile)
      email = profile[:email].to_s.strip.downcase.presence
      return fail_with('oauthEmailCollision', 409) if email && database.users.exists?(email:)

      database.users.create!(oauth_user_attrs(server, oauth_id, profile, email))
    end

    def oauth_user_attrs(server, oauth_id, profile, email)
      { username: profile[:username] || email || "#{server}_#{oauth_id}", email:,
        name: profile[:name].to_s[0, 255], password_digest: '',
        oauth_server: server, oauth_id:, oauth_data: profile[:oauthData] }
    end

    def apply_plan_update(plan_key)
      plans = Bond.get(:plans)
      return fail_with('invalidPlan', 400) if plans && !plan_key.empty? && !plans.find_plan(plan_key)

      @user.update!(plan_key: plan_key.empty? ? nil : plan_key)
      render json: { props: @user.profile }
    end
  end
end
