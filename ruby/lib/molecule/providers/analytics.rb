# frozen_string_literal: true

require 'forwardable'
require_relative 'mixpanel'
require_relative 'posthog'
require_relative 'axiom/ingester'

module Molecule
  module Providers
    # Axiom dataset event ingestion.
    class Axiom
      extend Forwardable

      def_delegators :@ingester, :enabled?, :dataset, :flush, :shutdown, :stats

      def initialize(**)
        @ingester = Ingester.new(**)
      end

      def identify(user)
        properties = defined_fields((user[:traits] || {}).merge(user.slice(:email, :name)))
        emit('identify', event: 'user.identified', userId: user[:user_id], properties:)
      end

      def track(name:, user_id: nil, anonymous_id: nil, timestamp: nil, properties: nil)
        emit('track', at: timestamp, event: name, userId: user_id, anonymousId: anonymous_id, properties:)
      end

      def page(view)
        properties = defined_fields((view[:properties] || {}).merge(view.slice(:name, :category, :url, :path,
                                                                               :referrer)))
        emit('page', event: 'page.view', userId: view[:user_id], anonymousId: view[:anonymous_id], properties:)
      end

      def group(id, traits = nil)
        emit('group', event: 'group', groupId: id, properties: traits)
      end

      private

      def emit(kind, at: nil, **fields)
        @ingester.ingest(defined_fields({ _time: (at || Time.now).getutc.iso8601(3), kind:, **fields }))
      end

      def defined_fields(fields)
        fields.compact.reject { |_, value| value == '' }
      end
    end
  end
end
