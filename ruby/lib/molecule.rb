# frozen_string_literal: true

require_relative 'molecule/bond'
require_relative 'molecule/middleware'
require_relative 'molecule/locales'
require_relative 'molecule/engine' if defined?(Rails::Engine)
require_relative 'molecule/utilities/rank_score'
require_relative 'molecule/utilities/slug'
require_relative 'molecule/utilities/spaced_repetition'
