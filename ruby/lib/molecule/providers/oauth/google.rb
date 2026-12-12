# frozen_string_literal: true

require_relative 'openid'

module Molecule
  module Providers
    module OAuth
      # Google OpenID Connect OAuth provider with configurable endpoints and PKCE support.
      class Google < OpenID
        LABEL = 'Google'
        URLS = {
          'AUTHORIZE_URL' => 'https://accounts.google.com/o/oauth2/v2/auth',
          'TOKEN_URL' => 'https://www.googleapis.com/oauth2/v4/token',
          'USER_URL' => 'https://www.googleapis.com/oauth2/v3/userinfo'
        }.freeze

        def authorization_fields(state) = { response_type: 'code', scope: 'openid email profile', state: }
        def validate_configuration = nil

        def profile(data, _token)
          subject = subject_id(data)
          email = present(data[:email])
          verified = !email.nil? && (data[:email_verified] == true || data[:verified_email] == true)
          { username: "#{email || subject}@#{server_name}", name: display_name(data), avatar: avatar(data),
            email:, emailVerified: verified, oauthServer: server_name, oauthId: subject, oauthData: data }.compact
        end
      end
    end
  end
end
