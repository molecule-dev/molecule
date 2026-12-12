# frozen_string_literal: true

require 'json'
require_relative '../../lib/molecule/providers/sql/store'
require_relative '../../lib/molecule/utilities/realtime_rooms'

class RoomTrace
  Rooms = Molecule::RealtimeRooms

  def initialize
    @events = []
    Molecule::Realtime.provider = self
  end

  def on_message(handler)
    @handler = handler
  end

  def broadcast(*args)
    @events << args
  end

  def exercise(input)
    create(input.fetch(:options))
    join
    check_roles
    messages(input.fetch(:event))
    finish
    @events
  end

  private

  def create(options)
    record do
      Rooms.create_room(id: options[:id], owner_id: options[:ownerId], kind: options[:kind],
                        capacity: options[:capacity],
                        join_code: options[:joinCode], is_public: options[:isPublic])
    end
  end

  def record
    @events << format_item(yield)
  rescue Rooms::RoomError => e
    @events << [e.class.name.split('::').last, e.message]
  end

  def format_item(item)
    time = item[:joinedAt] || item[:createdAt]
    item.except(:joinedAt, :createdAt).merge(timed: time.is_a?(Time))
  end

  def join
    record { Rooms.join_room('one', 'guest', 'bad') }
    2.times { record { Rooms.join_room('one', 'guest', 'class-code') } }
    record { Rooms.join_room('one', 'third', 'class-code') }
  end

  def check_roles
    record { Rooms.assert_can_act('one', 'guest', 'host') }
    record { Rooms.assert_can_act('one', 'host', 'guest') }
    record { Rooms.assert_can_act('one', 'third') }
    @events << Rooms.list_members('one').map { |member| format_item(member) }
  end

  def finish
    Rooms.leave_room('one', 'guest')
    @events << Rooms.list_members('one').map { |member| format_item(member) }
    Rooms.close_room('one')
    record { Rooms.join_room('one', 'guest') }
  end

  def log_event(event)
    @events << event.merge(sentAt: event[:sentAt].utc.iso8601(3))
  end

  def messages(event)
    unsubscribe = Rooms.subscribe('one') { |received| log_event(received) }
    log_event(Rooms.broadcast('one', kind: event[:kind], payload: event[:payload],
                                     sent_at: Time.iso8601(event[:sentAt])))
    @handler.call(Rooms.channel_for('one'), 'guest', event[:kind], event)
    2.times { unsubscribe.call }
    @handler.call(Rooms.channel_for('one'), 'guest', event[:kind], event)
  end
end

input = JSON.parse($stdin.read, symbolize_names: true)
pool = Molecule::Providers::Sql::Pool.new(:sqlite, ':memory:')
Molecule::Database.pool = pool
Molecule::Database.store = Molecule::Providers::Sql::Store.new(pool)
input.fetch(:ddl).each { |ddl| pool.query(ddl) }
puts JSON.generate(RoomTrace.new.exercise(input))
pool.close
