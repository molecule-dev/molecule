# frozen_string_literal: true

require_relative '../../http'
require_relative '../../interfaces/ai'
require_relative 'support'
require_relative 'workflow_safe_evaluator'

module Molecule
  module Ai
    module Pipelines
      # Trigger / condition / action / http / ai_prompt workflow engine (@molecule/api-ai-workflow-engine).
      module WorkflowEngine
        TEMPLATE_RE = /\$\{\$\.([^}]+)\}/

        # Recursive `${$.path}` template resolver and dotted-path context writer.
        module ContextTools
          module_function

          def resolve_templates(value, ctx)
            return resolve_string(value, ctx) if value.is_a?(String)
            return value.map { |item| resolve_templates(item, ctx) } if value.is_a?(Array)
            return value.transform_values { |val| resolve_templates(val, ctx) } if value.is_a?(Hash)

            value
          end

          def resolve_string(str, ctx)
            str.gsub(TEMPLATE_RE) do
              val = dig_path(ctx, Regexp.last_match(1))
              val.nil? ? '' : val.to_s
            end
          end

          def dig_path(ctx, path)
            path.split('.').reduce(ctx) do |cur, part|
              return nil unless cur.is_a?(Hash) || cur.is_a?(Array)

              found, val = lookup_step(cur, part)
              return nil unless found

              val
            end
          end

          def lookup_step(cur, part)
            if cur.is_a?(Hash)
              return [true, cur[part]] if cur.key?(part)
              return [true, cur[part.to_sym]] if cur.key?(part.to_sym)

              return [false, nil]
            end
            idx = Integer(part, 10, exception: false)
            idx && idx >= 0 && idx < cur.length ? [true, cur[idx]] : [false, nil]
          end

          def set_context_path(ctx, path, value)
            parts = path.split('.')
            cur = ctx
            parts[0...-1].each do |part|
              key = key_for(cur, part)
              cur[key] = {} unless cur[key].is_a?(Hash)
              cur = cur[key]
            end
            cur[key_for(cur, parts.last)] = value
          end

          def key_for(hash, part)
            return part if hash.key?(part)
            return part.to_sym if hash.key?(part.to_sym)

            hash.keys.first.is_a?(String) ? part : part.to_sym
          end
        end

        # Executes HTTP and AI prompt steps for WorkflowEngine::Engine.
        module StepRunners
          module_function

          def run_delay(step)
            ms = Support.fetch(step, :ms).to_f
            sleep(ms / 1000.0) if ms.positive?
          end

          def run_http(step, ctx)
            url = ContextTools.resolve_templates(Support.fetch(step, :url), ctx)
            res = Molecule::HTTP.request(url, **build_http_options(step, ctx))
            output = Support.fetch(step, :output)
            return unless output && !output.empty?

            ContextTools.set_context_path(ctx, output, project_http_response(res))
          end

          def project_http_response(res)
            {
              status: Support.fetch(res, :status), statusText: Support.fetch(res, :statusText),
              headers: Support.fetch(res, :headers), data: Support.fetch(res, :data)
            }
          end

          def build_http_options(step, ctx)
            opts = { method: Support.fetch(step, :method) || 'GET' }
            %i[headers params].each do |key|
              val = Support.fetch(step, key)
              opts[key] = ContextTools.resolve_templates(val, ctx) if val
            end
            body = Support.fetch(step, :body)
            opts[:body] = ContextTools.resolve_templates(body, ctx) unless body.nil?
            opts
          end

          def run_ai_prompt(step, ctx)
            raise "No AI provider bonded \u2014 ai_prompt step requires one" unless Molecule::Ai.provider?

            ai = Molecule::Ai.require_provider
            prompt = ContextTools.resolve_templates(Support.fetch(step, :prompt), ctx)
            answer = Support.stream_text(ai.chat(messages: [{ role: 'user', content: prompt }]))
            ContextTools.set_context_path(ctx, Support.fetch(step, :output), answer)
          end
        end

        # Executable workflow engine instance returned by create_workflow_engine.
        class Engine
          def initialize(opts)
            @triggers = Support.fetch(opts, :triggers) || {}
            @actions = Support.fetch(opts, :actions) || {}
            @evaluator = resolve_evaluator(opts)
          end

          def execute(definition)
            trigger_name = Support.fetch(definition, :trigger)
            trigger_fn = Support.fetch(@triggers, trigger_name)
            return trigger_error({}, "Unknown trigger: #{trigger_name}") unless trigger_fn

            ctx, err = run_trigger(trigger_fn, Support.fetch(definition, :triggerInput) || {})
            return trigger_error(ctx, err) if err

            run_steps(Support.fetch(definition, :steps) || [], ctx)
          end

          private

          def resolve_evaluator(opts)
            custom = Support.fetch(opts, :conditionEvaluator) || Support.fetch(opts, :condition_evaluator)
            return custom if custom

            unsafe = Support.fetch(opts, :allowUnsafeConditionEval) || Support.fetch(opts, :allow_unsafe_condition_eval)
            unsafe ? SafeEvaluator.method(:unsafe_evaluate_condition?) : SafeEvaluator.method(:safe_evaluate_condition?)
          end

          def run_trigger(trigger_fn, trigger_input)
            ctx = trigger_input.dup
            output = trigger_fn.call(ctx)
            ctx.merge!(output) if output.is_a?(Hash)
            [ctx, nil]
          rescue StandardError => e
            [ctx, e.message]
          end

          def trigger_error(ctx, message)
            { ok: false, context: ctx,
              trace: [{ index: -1, type: 'condition', outcome: 'errored', error: message }] }
          end

          def run_steps(steps, ctx)
            trace = []
            steps.each_with_index do |step, idx|
              halt = execute_step(step, idx, ctx, trace)
              return halt if halt
            end
            { ok: true, context: ctx, trace: }
          end

          def execute_step(step, idx, ctx, trace)
            type = Support.fetch(step, :type)
            return run_condition_step(step, idx, ctx, trace) if type == 'condition'

            dispatch_non_condition(type, step, ctx)
            trace << { index: idx, type:, outcome: 'executed' }
            nil
          rescue StandardError => e
            trace << { index: idx, type:, outcome: 'errored', error: e.message }
            { ok: false, context: ctx, trace: }
          end

          def run_condition_step(step, idx, ctx, trace)
            passed = @evaluator.call(Support.fetch(step, :expression), ctx)
            trace << { index: idx, type: 'condition', outcome: passed ? 'executed' : 'skipped' }
            passed ? nil : { ok: true, context: ctx, trace: }
          end

          def dispatch_non_condition(type, step, ctx)
            case type
            when 'delay' then StepRunners.run_delay(step)
            when 'action' then run_action(step, ctx)
            when 'http' then StepRunners.run_http(step, ctx)
            when 'ai_prompt' then StepRunners.run_ai_prompt(step, ctx)
            else raise "Unsupported step type: #{type}"
            end
          end

          def run_action(step, ctx)
            name = Support.fetch(step, :action)
            action = Support.fetch(@actions, name)
            raise "Unknown action: #{name}" unless action

            params = ContextTools.resolve_templates(Support.fetch(step, :params) || {}, ctx)
            result = action.call(params)
            output = Support.fetch(step, :output)
            ContextTools.set_context_path(ctx, output, result) if output && !output.empty?
          end
        end

        module_function

        def safe_evaluate_condition?(expression, context)
          SafeEvaluator.safe_evaluate_condition?(expression, context)
        end

        def unsafe_evaluate_condition?(expression, context)
          SafeEvaluator.unsafe_evaluate_condition?(expression, context)
        end

        def create_workflow_engine(opts)
          Engine.new(opts)
        end
      end
    end
  end
end
