# frozen_string_literal: true

require 'base64'
require_relative 'base'

module Molecule
  module Providers
    module OAuth
      # Facebook returns a nested picture record and does not attest email ownership.
      class Facebook < Base
        LABEL = 'Facebook'
        URLS = { 'AUTHORIZE_URL' => 'https://www.facebook.com/dialog/oauth',
                 'TOKEN_URL' => 'https://graph.facebook.com/oauth/access_token',
                 'USER_URL' => 'https://graph.facebook.com/me?fields=id,name,email,picture.type(large)' }.freeze

        def supports_pkce? = false
        def authorization_fields(state) = { response_type: 'code', scope: 'email,public_profile', state: state }
        def token_params(code, _verifier, redirect) = super(code, nil, redirect).except(:code_verifier, :grant_type)

        def rejected_response?(data)
          error = data[:error]
          super || (error.is_a?(Hash) && error[:type] == 'OAuthException' && error[:code] == 100 &&
            [36_007, 36_008, 36_009].include?(error[:error_subcode]))
        end

        def profile(data, _token)
          result = identity(data, :email)
          result.merge(name: present(data[:name]), email: present(data[:email]), emailVerified: false,
                       avatar: picture(data[:picture])).compact
        end

        private

        def valid_id?(value) = value.is_a?(String) && !value.strip.empty?

        def picture(record)
          data = record[:data] if record.is_a?(Hash)
          present(data[:url]) if data.is_a?(Hash) && data[:is_silhouette] != true
        end
      end

      # Twitter authenticates token requests with HTTP Basic and wraps profiles under data.
      class Twitter < Base
        LABEL = 'Twitter'
        URLS = { 'AUTHORIZE_URL' => 'https://x.com/i/oauth2/authorize',
                 'TOKEN_URL' => 'https://api.twitter.com/2/oauth2/token',
                 'USER_URL' => 'https://api.twitter.com/2/users/me' }.freeze

        def parameters(state, redirect) = { response_type: 'code' }.merge(super)
        def authorization_fields(state) = { scope: 'users.read tweet.read', state: state }
        def token_params(code, verifier, redirect) = super.except(:client_secret)
        def credentials = Base64.strict_encode64("#{setting('CLIENT_ID')}:#{setting('CLIENT_SECRET')}")
        def token_headers = FORM.merge('Authorization' => "Basic #{credentials}")
        def sensitive = super + [credentials]

        def rejected_response?(data)
          super || (data[:error] == 'invalid_request' && /authorization code/i.match?(data[:error_description].to_s))
        end

        def endpoint(key)
          url = super
          return url unless key == 'USER_URL'

          uri = URI(url)
          return url if URI.decode_www_form(uri.query.to_s).to_h.key?('user.fields')

          update_query(uri, 'user.fields' => 'description,profile_image_url')
        end

        def profile(response, _token)
          data = response[:data]
          result = identity(data, :username)
          avatar = present(data[:profile_image_url])&.sub('_normal', '_400x400')
          result.merge(name: present(data[:name]), email: present(data[:email]), emailVerified: false,
                       bio: present(data[:description]), avatar: avatar).compact
        end

        private

        def valid_id?(value) = value.is_a?(String) && !value.strip.empty?
      end
    end
  end
end
