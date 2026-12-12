# frozen_string_literal: true

require_relative 'dependencies'
require_relative 'evaluator'
require_relative 'parser'
require_relative 'references'
require_relative 'values'

module Molecule
  module Utilities
    module FormulaEngine
      # Internal record and dependency-wiring helpers for Sheet.
      module SheetInternals
        private

        def ref_to_coord(ref)
          coord = References.parse_cell_reference(ref)
          raise ArgumentError, "Invalid cell reference: #{ref}" unless coord

          raise ArgumentError, "Reference out of bounds: #{ref}" if coord[:col] >= @num_cols || coord[:row] >= @num_rows

          coord
        end

        def detach_precedents(key)
          existing = @cells[key]
          return unless existing

          existing[:precedents].each { |dep| @dependents[dep]&.delete(key) }
        end

        def wire_precedents(key, ast)
          precedents = Set.new
          return precedents unless ast

          Dependencies.collect_references(ast).each do |coord|
            dep = References.coord_key(coord)
            precedents.add(dep)
            (@dependents[dep] ||= Set.new).add(key)
          end
          precedents
        end

        def assign_cell(coord, cell_spec, options)
          key = References.coord_key(coord)
          detach_precedents(key)
          precedents = wire_precedents(key, cell_spec[:ast])
          @cells[key] = cell_spec.merge(precedents:, computed: cell_spec[:value])
          evaluate_key(key, options, Set.new) if cell_spec[:ast]
          recompute_downstream(key, options)
        end

        def collect_affected(root_key)
          affected = Set.new
          stack = [root_key]
          until stack.empty?
            (@dependents[stack.pop] || []).each do |target|
              next if affected.include?(target)

              affected.add(target)
              stack << target
            end
          end
          affected
        end

        def recompute_downstream(root_key, options)
          affected = collect_affected(root_key)
          return if affected.empty?

          sorted = Dependencies.topological_sort(@dependents, affected.to_a)
          apply_sorted(sorted, options)
        end

        def apply_sorted(sorted, options)
          sorted[:order].each { |key| evaluate_key(key, options, sorted[:cycle]) }
          sorted[:cycle].each do |key|
            @cells[key][:computed] = Values.make_error('#CIRC!') if @cells[key]
          end
        end

        def evaluate_key(key, options, cycle_set)
          cell = @cells[key]
          return unless cell
          return cell[:computed] = Values.make_error('#CIRC!') if cycle_set.include?(key)
          return cell[:computed] = cell[:value] unless cell[:ast]

          val = Evaluator.evaluate(cell[:ast], ->(coord) { resolve_for_key(coord, cycle_set) }, **options)
          cell[:computed] = val
          cell[:value] = val if Values.error?(val)
        end

        def resolve_for_key(coord, cycle_set)
          target_key = References.coord_key(coord)
          return Values.make_error('#CIRC!') if cycle_set.include?(target_key)

          @cells[target_key]&.fetch(:computed)
        end
      end

      # Stateful in-memory spreadsheet with incremental dependency recomputation.
      class Sheet
        include SheetInternals

        DEFAULT_NUM_COLS = 16_384
        DEFAULT_NUM_ROWS = 1_048_576

        def initialize(num_cols: DEFAULT_NUM_COLS, num_rows: DEFAULT_NUM_ROWS)
          @cells = {}
          @dependents = {}
          @num_cols = num_cols
          @num_rows = num_rows
        end

        def set_value(ref, value, **options)
          assign_cell(ref_to_coord(ref), { value:, ast: nil, formula: nil }, options)
        end

        def set_formula(ref, formula, **options)
          coord = ref_to_coord(ref)
          ast = Parser.parse_formula(formula)
          assign_cell(coord, { value: nil, ast:, formula: }, options)
        rescue StandardError => e
          assign_cell(coord, { value: Values.make_error('#VALUE!', e.message), ast: nil, formula: }, options)
        end

        def clear(ref, **options)
          key = References.coord_key(ref_to_coord(ref))
          detach_precedents(key)
          @cells.delete(key)
          recompute_downstream(key, options)
        end

        def get_value(ref)
          cell = @cells[References.coord_key(ref_to_coord(ref))]
          cell ? cell[:computed] : nil
        end

        def get_formula(ref)
          @cells.dig(References.coord_key(ref_to_coord(ref)), :formula)
        end

        def recompute_all(**options)
          sorted = Dependencies.topological_sort(@dependents, @cells.keys)
          apply_sorted(sorted, options)
        end

        def evaluate_formula(formula, **)
          ast = Parser.parse_formula(formula)
          Evaluator.evaluate(ast, ->(coord) { @cells.dig(References.coord_key(coord), :computed) }, **)
        rescue StandardError => e
          Values.make_error('#VALUE!', e.message)
        end
      end
    end
  end
end
