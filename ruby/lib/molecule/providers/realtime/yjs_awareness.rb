# frozen_string_literal: true

require 'json'
require_relative 'yjs_crdt'

module Molecule
  module Providers
    module Realtime
      # Internal update application, clock comparison, and listener dispatch for YAwareness.
      module YAwarenessInternals
        private

        def update_local_map(state)
          state.nil? ? @states.delete(@client_id) : @states[@client_id] = state
        end

        def emit_local_change(prev, state)
          bucket = classify_local_transition(prev, state)
          return unless bucket

          changes = { added: [], updated: [], removed: [] }
          changes[bucket] << @client_id
          emit_update(changes, 'local')
        end

        def classify_local_transition(prev, state)
          return :removed if state.nil? && !prev.nil?
          return :added if prev.nil? && !state.nil?

          :updated unless state.nil?
        end

        def bump_local_meta(cid)
          return unless cid == @client_id

          meta = (@meta[cid] ||= { clock: 0, last_updated: Time.now.to_f })
          meta[:clock] += 1
          meta[:last_updated] = Time.now.to_f
        end

        def apply_one_entry(dec, changes)
          cid = dec.read_var_uint
          clock = dec.read_var_uint
          state = JSON.parse(dec.read_var_string)
          prev_meta = @meta[cid]
          prev_state = @states[cid]
          return unless accept_clock?(prev_meta, prev_state, clock, state)

          record_entry(cid, clock, state, prev_state, changes)
        end

        def accept_clock?(prev_meta, prev_state, clock, state)
          return true if prev_meta.nil? || prev_meta[:clock] < clock

          prev_meta[:clock] == clock && state.nil? && !prev_state.nil?
        end

        def record_entry(cid, clock, state, prev_state, changes)
          @meta[cid] = { clock:, last_updated: Time.now.to_f }
          if state.nil?
            @states.delete(cid)
            changes[:removed] << cid unless prev_state.nil?
          else
            @states[cid] = state
            (prev_state.nil? ? changes[:added] : changes[:updated]) << cid
          end
        end

        def emit_update(changes, origin)
          list = @listeners['update'].dup
          @listeners['update'].reject! { |item| item.is_a?(Hash) && item[:once] }
          list.each do |entry|
            fn = entry.is_a?(Hash) ? entry[:fn] : entry
            fn.call(changes, origin)
          end
        end
      end

      # Wire-compatible y-protocols/awareness state container and binary codec.
      class YAwareness
        include YAwarenessInternals

        attr_reader :doc, :client_id, :states, :meta

        alias get_states states

        def initialize(doc)
          @doc = doc
          @client_id = doc.client_id
          @states = {}
          @meta = {}
          @listeners = Hash.new { |h, k| h[k] = [] }
          @destroyed = false
          self.local_state = {}
        end

        def destroyed? = @destroyed
        def local_state = @states[@client_id]

        def local_state=(state)
          prev = @states[@client_id]
          clock = (@meta[@client_id]&.fetch(:clock, 0) || 0) + 1
          @meta[@client_id] = { clock:, last_updated: Time.now.to_f }
          update_local_map(state)
          emit_local_change(prev, state)
        end
        alias set_local_state local_state=

        def on(event, &block) = @listeners[event.to_s] << block
        def once(event, &block) = @listeners[event.to_s] << { once: true, fn: block }

        def off(event, handler)
          @listeners[event.to_s].reject! do |item|
            item.equal?(handler) || (item.is_a?(Hash) && item[:fn].equal?(handler))
          end
        end

        def apply_update(update, origin = nil)
          dec = Lib0::Decoder.new(update)
          changes = { added: [], updated: [], removed: [] }
          dec.read_var_uint.times { apply_one_entry(dec, changes) }
          emit_update(changes, origin) unless changes.values.all?(&:empty?)
          nil
        end

        def remove_states(clients, origin = nil)
          removed = clients.select { |cid| @states.key?(cid) }
          removed.each do |cid|
            @states.delete(cid)
            bump_local_meta(cid)
          end
          emit_update({ added: [], updated: [], removed: }, origin) unless removed.empty?
          nil
        end

        def encode_update(clients = @states.keys)
          enc = Lib0::Encoder.new
          enc.write_var_uint(clients.length)
          clients.each do |cid|
            enc.write_var_uint(cid)
            enc.write_var_uint(@meta.fetch(cid).fetch(:clock))
            enc.write_var_string(JSON.generate(@states[cid]))
          end
          enc.bytes
        end

        def destroy
          @destroyed = true
          @states.clear
          @meta.clear
          @listeners.clear
          nil
        end
      end
    end
  end
end
