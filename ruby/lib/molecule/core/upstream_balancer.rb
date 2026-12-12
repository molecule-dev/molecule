# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Operations for the optional upstream-balancer service.
  module UpstreamBalancer
    extend Core

    bond_type 'upstream-balancer', required: false,
                                   error: 'No upstream-balancer provider set. Bond one ' \
                                          '(e.g. @molecule/api-upstream-balancer-default) at startup.'

    def self.pick_upstream(host, members)
      provider.pick(host, members)
    end

    def self.pick_retry_upstream(host, avoid, members)
      provider.pick_retry(host, avoid, members)
    end

    def self.note_upstream_failure(upstream)
      provider.note_failure(upstream)
      nil
    end

    def self.note_upstream_success(upstream)
      provider.note_success(upstream)
      nil
    end

    def self.upstream_suspect(upstream)
      provider.is_suspect(upstream)
    end

    def self.mark_upstream_draining(key)
      provider.mark_draining(key)
      nil
    end

    def self.clear_upstream_draining(key)
      provider.clear_draining(key)
      nil
    end

    def self.upstream_draining(upstream)
      provider.is_draining(upstream)
    end

    def self.reset_upstream_balancer_for_test
      provider.reset
      nil
    end
  end
end
