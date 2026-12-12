# frozen_string_literal: true

require_relative '../i18n'

module Molecule
  # Resource handlers use a shared error envelope and may serve anonymous reads.
  class ResourceController < BaseController
    private

    def authenticate
      @bearer = bearer_token
      claims = tokens.verify(@bearer || cookies[cookie_name].to_s)
      load_session(claims) if claims
      return renew_session(claims) if @user
      return if public_read?

      resource_error('resource.error.unauthorized', 'Unauthorized.', 401)
    end

    def public_read? = false

    def resource_error(key, fallback, status)
      render json: { error: Molecule::I18n.t(key, default: fallback), errorKey: key }, status:
    end

    def page_size
      size = params[:limit].to_s.to_i
      size.zero? ? 20 : size.clamp(1, 500)
    end

    def pagination = { limit: page_size, offset: params[:offset].to_s.to_i }
  end
end
