# frozen_string_literal: true

require_relative 'web_search'
require_relative 'ai'
require_relative 'text'
require_relative 'media'
require_relative 'translation'
require_relative 'push'
require_relative 'monitor'

module Molecule
  module Providers
    module Hosted
      FACTORIES = { **MEDIA_FACTORIES, **AI_FACTORIES, **TEXT_FACTORIES,
        'ai-translation-molecule' => [:'ai-translation', -> { Translation.new }],
        'push-notifications-molecule' => [:'push-notifications', -> { Push.new }],
        'uptime-molecule' => [:uptime, -> { Monitor.new }],
        'uptime-fetch' => [:uptime, lambda {
          require_relative '../uptime'
          UptimeFetch.new
        }],
        'web-search-molecule' => [:'web-search', -> { WebSearch.new }] }.freeze
    end
  end
end
