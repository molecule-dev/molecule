# frozen_string_literal: true

require_relative 'profiles'
require_relative 'openid'
require_relative '../../oauth'
require_relative 'social'

module Molecule
  module Providers
    # Authorization clients use the registered server name.
    module OAuth
      FACTORIES = {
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
