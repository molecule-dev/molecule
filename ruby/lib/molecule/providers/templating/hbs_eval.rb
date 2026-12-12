# frozen_string_literal: true

require_relative 'hbs_parser'

module Molecule
  module Providers
    module Templating
      # Wrapper marking helper output as pre-escaped HTML (matching Handlebars.SafeString).
      class SafeString
        attr_reader :string

        def initialize(string)
          @string = string.to_s
        end

        def to_s = @string
      end

      # Path resolution, truthiness, and HTML escaping helpers for Handlebars evaluation.
      module HbsPathResolver
        ESCAPE_CHARS = {
          '&' => '&amp;', '<' => '&lt;', '>' => '&gt;',
          '"' => '&quot;', "'" => '&#x27;', '`' => '&#x60;', '=' => '&#x3D;'
        }.freeze
        FALSY_LITERALS = [nil, false, ''].freeze

        module_function

        def escape_html(str)
          str.to_s.gsub(/[&<>"'`=]/) { |ch| ESCAPE_CHARS[ch] }
        end

        def falsy?(val, include_zero: false)
          return !include_zero if val.is_a?(Numeric) && val.zero?
          return true if FALSY_LITERALS.include?(val)

          val.is_a?(Array) && val.empty?
        end

        def resolve_path(path, frame)
          return resolve_data_path(path, frame) if path.data

          bp = resolve_block_param(path, frame)
          return bp unless bp == :not_found

          ctx = frame[:contexts][path.depth]
          walk_parts(ctx, path.parts)
        end

        def resolve_data_path(path, frame)
          walk_parts(frame[:data][path.parts.first], path.parts[1..] || [])
        end

        def resolve_block_param(path, frame)
          return :not_found unless path.depth.zero? && !path.parts.empty?

          head = path.parts.first
          scope = frame[:block_params].find { |entry| entry.key?(head) }
          scope ? walk_parts(scope[head], path.parts[1..] || []) : :not_found
        end

        def walk_parts(root, parts)
          parts.reduce(root) { |cur, part| fetch_property(cur, part) }
        end

        def fetch_property(obj, key)
          return nil if obj.nil? || key.nil?
          return obj[key.to_i] if obj.is_a?(Array) && key.to_s.match?(/\A\d+\z/)

          fetch_hash_key(obj, key.to_s)
        end

        def fetch_hash_key(obj, str_k)
          return nil unless obj.is_a?(Hash)
          return obj[str_k] if obj.key?(str_k)
          return obj[str_k.to_sym] if obj.key?(str_k.to_sym)

          nil
        end

        def context_owns?(ctx, key)
          ctx.is_a?(Hash) && (ctx.key?(key) || ctx.key?(key.to_sym))
        end

        def path_name(expr)
          expr.is_a?(HbsExprParser::Path) && expr.parts.length == 1 && expr.depth.zero? ? expr.parts.first : nil
        end

        def build_block_param_scope(names, values)
          return nil unless names && !names.empty?

          names.each_with_index.to_h { |name, idx| [name, values[idx]] }
        end

        def each_entries(col)
          return col.each_with_index.map { |val, idx| [idx, val] } if col.is_a?(Array)
          return col.map { |key, val| [key.to_s, val] } if col.is_a?(Hash)

          []
        end
      end

      # Block and partial evaluation helpers mixed into HbsEvaluator.
      module HbsBlockEval
        BUILTIN_BLOCKS = %w[if unless each with].freeze

        private

        def eval_block(node, frame)
          return eval_partial_block(node, frame) if node.partial_block
          return eval_builtin_block(node, frame) if BUILTIN_BLOCKS.include?(node.name) && !@helpers.key?(node.name)

          eval_custom_or_section_block(node, frame)
        end

        def eval_builtin_block(node, frame)
          case node.name
          when 'if' then eval_if(node, frame, false)
          when 'unless' then eval_if(node, frame, true)
          when 'each' then eval_each(node, frame)
          when 'with' then eval_with(node, frame)
          end
        end

        def eval_if(node, frame, invert)
          val = eval_first_arg(node.call, frame)
          include_zero = eval_hash_arg(node.call[:hash], 'includeZero', frame) == true
          truthy = !HbsPathResolver.falsy?(val, include_zero:)
          truthy = !truthy if invert ^ node.inverted
          eval_nodes(truthy ? node.body : node.inverse, frame)
        end

        def eval_each(node, frame)
          entries = HbsPathResolver.each_entries(eval_first_arg(node.call, frame))
          return eval_nodes(node.inverse, frame) if entries.empty?

          bp_names = node.call[:block_params]
          entries.each_with_index.map do |(key, val), idx|
            eval_nodes(node.body, child_each_frame(frame, val, [key, idx, entries.length], bp_names))
          end.join
        end

        def child_each_frame(frame, val, meta, bp_names)
          key, idx, total = meta
          data = frame[:data].merge('index' => idx, 'key' => key, 'first' => idx.zero?, 'last' => idx == total - 1)
          push_scope(frame.merge(data:), val, bp_names, [val, key])
        end

        def eval_with(node, frame)
          val = eval_first_arg(node.call, frame)
          return eval_nodes(node.inverse, frame) if HbsPathResolver.falsy?(val)

          eval_nodes(node.body, push_scope(frame, val, node.call[:block_params], [val]))
        end

        def push_scope(frame, val, bp_names, bp_vals)
          bp = HbsPathResolver.build_block_param_scope(bp_names, bp_vals)
          block_params = bp ? [bp, *frame[:block_params]] : frame[:block_params]
          frame.merge(contexts: [val, *frame[:contexts]], block_params:)
        end

        def eval_custom_or_section_block(node, frame)
          helper = @helpers[node.name]
          return eval_mustache_section(node, frame) unless helper

          args = eval_args(node.call[:args], frame)
          hash = eval_hash(node.call[:hash], frame)
          call_helper(helper, args, build_block_options(node, hash, frame)).to_s
        end

        def eval_mustache_section(node, frame)
          val = eval_expr(node.call[:head], frame)
          falsy = HbsPathResolver.falsy?(val)
          return eval_nodes(falsy ? node.body : node.inverse, frame) if node.inverted
          return eval_nodes(node.inverse, frame) if falsy

          eval_truthy_section(node, val, frame)
        end

        def eval_truthy_section(node, val, frame)
          return val.map { |item| eval_nodes(node.body, push_context(frame, item)) }.join if val.is_a?(Array)

          eval_nodes(node.body, val.is_a?(Hash) ? push_context(frame, val) : frame)
        end

        def eval_partial(node, frame)
          name = resolve_partial_name(node.call[:head], frame)
          return eval_nodes(frame[:partial_block], frame) if name == '@partial-block' && frame[:partial_block]

          src = @partials[name]
          raise ArgumentError, "The partial #{name} could not be found" unless src

          eval_nodes(HbsParser.parse(src), frame.merge(contexts: [build_partial_context(node.call, frame)]))
        end

        def eval_partial_block(node, frame)
          name = resolve_partial_name(node.call[:head], frame)
          src = @partials[name]
          return eval_nodes(node.body, frame) unless src

          ctx = build_partial_context(node.call, frame)
          eval_nodes(HbsParser.parse(src), frame.merge(contexts: [ctx], partial_block: node.body))
        end

        def resolve_partial_name(head, frame)
          return eval_expr(head, frame).to_s if head.is_a?(HbsExprParser::SubExpr)
          return head.value.to_s if head.is_a?(HbsExprParser::Literal)

          head.raw
        end

        def build_partial_context(call, frame)
          base = call[:args].first ? eval_expr(call[:args].first, frame) : frame[:contexts].first
          hash = eval_hash(call[:hash], frame)
          return base if hash.empty?

          (base.is_a?(Hash) ? base.dup : {}).merge(hash)
        end
      end

      # Evaluates a parsed Handlebars AST against data, helpers, and partials.
      class HbsEvaluator
        include HbsBlockEval

        def self.escape_html(str) = HbsPathResolver.escape_html(str)
        def self.falsy?(val, include_zero: false) = HbsPathResolver.falsy?(val, include_zero:)

        def initialize(helpers:, partials:, no_escape: false)
          @helpers = helpers
          @partials = partials
          @no_escape = no_escape
        end

        def render(nodes, root_data)
          frame = { contexts: [root_data], data: { 'root' => root_data }, block_params: [], partial_block: nil }
          eval_nodes(nodes, frame)
        end

        def eval_nodes(nodes, frame)
          nodes.map { |node| eval_node(node, frame) }.join
        end

        private

        def eval_node(node, frame)
          case node
          when HbsParser::TextNode then node.text
          when HbsParser::MustacheNode then eval_mustache(node, frame)
          when HbsParser::BlockNode then eval_block(node, frame)
          when HbsParser::PartialNode then eval_partial(node, frame)
          else ''
          end
        end

        def eval_mustache(node, frame)
          val = eval_call(node.expr, frame)
          return '' if val.nil?
          return val.string if val.is_a?(SafeString)

          str = format_value(val)
          node.escaped && !@no_escape ? HbsPathResolver.escape_html(str) : str
        end

        def format_value(val)
          val.is_a?(Array) ? val.map { |item| format_value(item) }.join(',') : val.to_s
        end

        def eval_call(call, frame)
          head = call[:head]
          return nil unless head
          return eval_expr(head, frame) if call[:args].empty? && call[:hash].empty? && !helper_lookup(head, frame)

          invoke_helper_or_value(call, frame)
        end

        def invoke_helper_or_value(call, frame)
          helper = helper_lookup(call[:head], frame)
          return eval_builtin_inline(call, frame) unless helper

          args = eval_args(call[:args], frame)
          call_helper(helper, args, build_options(eval_hash(call[:hash], frame), frame))
        end

        def eval_builtin_inline(call, frame)
          name = HbsPathResolver.path_name(call[:head])
          return eval_lookup(call[:args], frame) if name == 'lookup'
          return '' if name == 'log'

          eval_expr(call[:head], frame)
        end

        def eval_lookup(args, frame)
          obj = args[0] ? eval_expr(args[0], frame) : nil
          key = args[1] ? eval_expr(args[1], frame) : nil
          HbsPathResolver.fetch_property(obj, key)
        end

        def helper_lookup(head, frame)
          name = HbsPathResolver.path_name(head)
          return nil unless name && !head.data
          return nil if HbsPathResolver.context_owns?(frame[:contexts].first, name) && !@helpers.key?(name)

          @helpers[name]
        end

        def eval_expr(expr, frame)
          case expr
          when HbsExprParser::Literal then expr.value
          when HbsExprParser::SubExpr then eval_call({ head: expr.head, args: expr.args, hash: expr.kwargs }, frame)
          when HbsExprParser::Path then HbsPathResolver.resolve_path(expr, frame)
          end
        end

        def eval_first_arg(call, frame) = call[:args].first ? eval_expr(call[:args].first, frame) : nil
        def eval_args(args, frame) = args.map { |arg| eval_expr(arg, frame) }
        def eval_hash(hash, frame) = hash.transform_values { |val| eval_expr(val, frame) }
        def eval_hash_arg(hash, key, frame) = hash[key] ? eval_expr(hash[key], frame) : nil
        def push_context(frame, ctx) = frame.merge(contexts: [ctx, *frame[:contexts]])

        def build_options(hash, frame)
          { hash:, data: frame[:data], fn: ->(_c = nil) { '' }, inverse: ->(_c = nil) { '' } }
        end

        def build_block_options(node, hash, frame)
          {
            hash:, data: frame[:data],
            fn: ->(ctx = frame[:contexts].first) { eval_nodes(node.body, push_context(frame, ctx)) },
            inverse: ->(ctx = frame[:contexts].first) { eval_nodes(node.inverse, push_context(frame, ctx)) }
          }
        end

        def call_helper(helper, args, options)
          arity = helper.arity
          arity.negative? || arity > args.length ? helper.call(*args, options) : helper.call(*args.first(arity))
        end
      end
    end
  end
end
