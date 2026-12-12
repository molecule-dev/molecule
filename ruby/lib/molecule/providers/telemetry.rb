# frozen_string_literal: true

module Molecule
  module Providers
    TELEMETRY_FACTORIES = {
      'logger-console' => [:logger, -> { Logger::Console }],
      'logger-axiom' => [:logger, -> { Axiom::Logger.new }],
      'logger-loglevel' => [:logger, -> { LogLevel.new }],
      'analytics-http' => [:analytics, -> { HttpAnalytics.new }],
      'analytics-mixpanel' => [:analytics, -> { Mixpanel.new }],
      'analytics-posthog' => [:analytics, -> { PostHog.new }],
      'analytics-axiom' => [:analytics, -> { Axiom.new }]
    }.freeze
  end
end
