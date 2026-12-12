# frozen_string_literal: true

require_relative 'profiles'
require_relative 'openid'
require_relative '../../oauth'
require_relative 'social'
require_relative 'apple'
require_relative 'google'
require_relative 'microsoft'

module Molecule
  module Providers
    # Authorization clients use the registered server name.
    module OAuth
      FACTORIES = {
        'oauth-apple' => [:oauth, -> { Apple.new }],
        'oauth-google' => [:oauth, -> { Google.new }],
        'oauth-microsoft' => [:oauth, -> { Microsoft.new }],
        'oauth-facebook' => [:oauth, -> { Facebook.new }],
        'oauth-twitter' => [:oauth, -> { Twitter.new }],
        'oauth-github' => [:oauth, -> { GitHub.new }],
        'oauth-gitlab' => [:oauth, -> { GitLab.new }],
        'oauth-discord' => [:oauth, -> { Discord.new }],
        'oauth-linkedin' => [:oauth, -> { LinkedIn.new }],
        'oauth-slack' => [:oauth, -> { Slack.new }]
      }.freeze
    end
  end
end
