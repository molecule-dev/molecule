# frozen_string_literal: true

require_relative 'web_search'
require_relative 'ai'
require_relative 'text'
require_relative 'media'

module Molecule
  module Providers
    module Hosted
      FACTORIES = { **MEDIA_FACTORIES, **AI_FACTORIES, **TEXT_FACTORIES,
        'web-search-molecule' => [:'web-search', -> { WebSearch.new }] }.freeze
    end
  end
end
