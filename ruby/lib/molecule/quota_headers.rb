# frozen_string_literal: true

module Molecule
  # Rack 3 requires lowercase header names and a reset time in whole epoch seconds.
  module QuotaHeaders
    def self.for(quota)
      headers = { 'ratelimit-limit' => quota[:total].to_s, 'ratelimit-remaining' => quota[:remaining].to_s,
                  'ratelimit-reset' => quota[:resetAt].ceil.to_i.to_s }
      headers['retry-after'] = quota.fetch(:retryAfter, 1).to_s unless quota[:allowed]
      headers
    end
  end
end
