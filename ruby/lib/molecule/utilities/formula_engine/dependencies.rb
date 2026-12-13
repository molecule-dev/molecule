# frozen_string_literal: true

require_relative 'references'

module Molecule
  module Utilities
    module FormulaEngine
      # Dependency graph traversal and Kahn topological sort for cycle detection.
      module Dependencies
        module_function

        def collect_references(node)
          acc = []
          walk(node, acc)
          acc
        end

        def walk(node, acc)
          case node[:kind]
          when 'reference' then acc << node[:coord]
          when 'range' then References.iterate_range(node[:range]) { |coord| acc << coord }
          when 'unary' then walk(node[:operand], acc)
          when 'binary' then walk_pair(node[:left], node[:right], acc)
          when 'call' then node[:args].each { |arg| walk(arg, acc) }
          end
        end

        def walk_pair(left, right, acc)
          walk(left, acc)
          walk(right, acc)
        end

        def topological_sort(dependents, keys)
          key_set = Set.new(keys)
          in_degree = build_in_degrees(dependents, key_set)
          order = drain_queue(dependents, key_set, in_degree)
          order_set = Set.new(order)
          cycle = Set.new(key_set.reject { |key| order_set.include?(key) })
          { order:, cycle: }
        end

        def build_in_degrees(dependents, key_set)
          in_degree = key_set.to_h { |key| [key, 0] }
          key_set.each do |key|
            (dependents[key] || []).each do |target|
              in_degree[target] += 1 if key_set.include?(target)
            end
          end
          in_degree
        end

        def drain_queue(dependents, key_set, in_degree)
          queue = in_degree.each_with_object([]) { |(key, deg), acc| acc << key if deg.zero? }
          order = []
          until queue.empty?
            key = queue.shift
            order << key
            decrement_neighbors(dependents[key], key_set, in_degree, queue)
          end
          order
        end

        def decrement_neighbors(outs, key_set, in_degree, queue)
          return unless outs

          outs.each do |target|
            next unless key_set.include?(target)

            in_degree[target] -= 1
            queue << target if in_degree[target].zero?
          end
        end
      end
    end
  end
end
