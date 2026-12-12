# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'

module RealtimeChecks
  def check_pending
    output, status = Open3.capture2('node', File.join(__dir__, 'reference/realtime.mjs'))
    assert status.success?
    @events = []
    attach(Molecule::Realtime)
    assert_equal JSON.parse(output), @events
  ensure
    Molecule::Bond.unexpect_bond(:realtime)
    Molecule::Bond.unbond(:realtime)
  end

  def attach(api)
    api.on_message { |room| "first:#{room}" }
    api.on_join_request { |room| room == 'private' }
    api.on_message { |room| "second:#{room}" }
    api.on_disconnection { |room| "left:#{room}" }
    api.on_connection { |room| "connected:#{room}" }
    api.provider = adapter('one')
    api.on_connection { |room| "later:#{room}" }
    api.provider = adapter('two')
    api.on_message { |room| "replacement:#{room}" }
  end

  def adapter(name)
    transport = Object.new
    events = @events
    %w[Connection Disconnection Message JoinRequest].each do |suffix|
      method = suffix.gsub(/([a-z])([A-Z])/, '\1_\2').downcase
      transport.define_singleton_method("on_#{method}") do |handler|
        events << [name, "on#{suffix}", handler.call('room')]
      end
    end
    transport
  end
end
