# frozen_string_literal: true

require_relative 'money'
require_relative 'schema'

module Molecule
  module Resources
    module Commerce
      module Invoice
        TABLE = 'invoices'
        MAX_PAGE = 2_147_483_647

        # Owner-scoped invoice CRUD, numbering, and payment recording service.
        module Service
          module_function

          def list_invoices_for_user(user_id, opts = {}) = Listing.list_invoices_for_user(user_id, opts)

          def get_invoice_for_user(invoice_id, user_id)
            row = Database.find_by_id(TABLE, invoice_id)
            row && row['user_id'] == user_id ? Money.to_invoice(row) : nil
          end

          def create_invoice_for_user(user_id, raw_data)
            data = Support.normalize_hash(raw_data)
            tax_rate = data.fetch('tax_rate', 0)
            totals = Money.compute_totals(data['items'], tax_rate)
            Persistence.write_invoice("invoice:number:#{user_id}") do
              attrs = build_create_attrs(user_id, data, tax_rate, totals)
              Money.to_invoice(Database.create(TABLE, attrs)[:data])
            end
          end

          def update_invoice_for_user(invoice_id, user_id, raw_patch)
            patch = Support.normalize_hash(raw_patch)
            Persistence.write_invoice("invoice:#{invoice_id}", invoice_id:) do
              existing = Database.find_by_id(TABLE, invoice_id)
              next nil unless existing && existing['user_id'] == user_id

              Database.update_by_id(TABLE, invoice_id, build_update_attrs(existing, patch))
              next_row = Database.find_by_id(TABLE, invoice_id)
              next_row ? Money.to_invoice(next_row) : nil
            end
          end

          def delete_invoice_for_user?(invoice_id, user_id)
            row = Database.find_by_id(TABLE, invoice_id)
            return false unless row && row['user_id'] == user_id

            Database.delete_by_id(TABLE, invoice_id)[:affected].to_i.positive?
          end

          class << self
            alias delete_invoice_for_user delete_invoice_for_user?
          end

          def record_payment(invoice_id, user_id, amount)
            unless amount.is_a?(Numeric) && amount.finite? && amount.positive?
              raise CodedError.new('invoice.invalidAmount', 'Invoice payment must be positive', status_code: 400)
            end

            Persistence.write_invoice("invoice:#{invoice_id}", invoice_id:) do
              existing = Database.find_by_id(TABLE, invoice_id)
              next nil unless existing && existing['user_id'] == user_id

              apply_payment(invoice_id, existing, amount)
            end
          end

          def apply_payment(invoice_id, existing, amount)
            sum = Money.add(Money.decimal(existing['amount_paid']), Money.decimal(amount))
            new_paid = Money.money(Money.cents(sum))
            fully_paid = new_paid >= Support.js_num(existing['total'])
            now = Support.iso_now
            updates = { 'amount_paid' => new_paid, 'status' => fully_paid ? 'paid' : 'partial', 'updated_at' => now }
            updates['paid_at'] = now if fully_paid
            Database.update_by_id(TABLE, invoice_id, updates)
            next_row = Database.find_by_id(TABLE, invoice_id)
            next_row ? Money.to_invoice(next_row) : nil
          end

          def build_create_attrs(user_id, data, tax_rate, totals)
            {
              user_id:, client_id: data['client_id'], number: Persistence.next_invoice_number(user_id), status: 'draft',
              items: data['items'], subtotal: totals['subtotal'], tax_rate:, tax_amount: totals['tax_amount'],
              total: totals['total'], amount_paid: 0, currency: data['currency'] || 'USD',
              issue_date: Time.now.utc.iso8601[0, 10], due_date: Money.due_date(data['due_date']),
              paid_at: nil, notes: data['notes']
            }
          end

          def build_update_attrs(existing, patch)
            updates = patch.dup
            updates['due_date'] = Money.due_date(patch['due_date']) if patch.key?('due_date')
            recompute_totals_if_needed(existing, patch, updates)
            now = Support.iso_now
            updates['updated_at'] = now
            mark_paid_if_transitioned(existing, patch, updates, now)
            updates
          end

          def recompute_totals_if_needed(existing, patch, updates)
            return unless patch['items'] || patch.key?('tax_rate')

            items = patch['items'] || Money.to_invoice(existing)['items']
            tax_rate = patch.key?('tax_rate') ? patch['tax_rate'] : Support.js_num(existing['tax_rate'])
            updates.merge!(Money.compute_totals(items, tax_rate))
          end

          def mark_paid_if_transitioned(existing, patch, updates, now)
            return unless patch['status'] == 'paid' && existing['status'] != 'paid'

            updates['paid_at'] = now
            updates['amount_paid'] = updates.fetch('total', Support.js_num(existing['total']))
          end
        end

        # Paged invoice listing and owner-scoped filters.
        module Listing
          module_function

          def list_invoices_for_user(user_id, opts = {})
            options = Support.normalize_hash(opts)
            page, limit = pagination(options)
            where = list_where(user_id, options)
            order = [{ field: 'issue_date', direction: 'desc' }, { field: 'created_at', direction: 'desc' },
                     { field: 'id', direction: 'asc' }]
            rows = Database.find_many(TABLE, where:, orderBy: order, limit:, offset: (page - 1) * limit)
            { 'data' => rows.map { |r| Money.to_invoice(r) }, 'total' => Database.count(TABLE, where),
              'page' => page, 'limit' => limit }
          end

          def pagination(options)
            [positive_page(options['page'], 1), positive_page(options['limit'], 50)]
          end

          def positive_page(value, fallback) = valid_page?(value) ? value.truncate.clamp(1, MAX_PAGE) : fallback
          def valid_page?(value) = value.is_a?(Numeric) && value.finite? && !value.zero?

          def list_where(user_id, opts)
            where = [{ field: 'user_id', operator: '=', value: user_id }]
            opts.slice('client_id', 'status').each do |field, value|
              where << { field:, operator: '=', value: } unless value.to_s.empty?
            end
            where
          end
        end

        # Invoice sequence allocation and transaction locking.
        module Persistence
          @mutex = Mutex.new

          module_function

          def next_invoice_number(user_id)
            year = Time.now.utc.year
            owner = { field: 'user_id', operator: '=', value: user_id }
            seq = 1 + Database.count(TABLE, [owner])
            loop do
              number = format('INV-%<year>d-%<seq>04d', year:, seq:)
              found = Database.find_one(TABLE, [owner, { field: 'number', operator: '=', value: number }])
              return number unless found

              seq += 1
            end
          end

          def write_invoice(key, invoice_id: nil, &block)
            if Support.transactions_supported?
              pg = Support.postgres_pool?
              return Database.with_transaction { lock_invoice(pg, key, invoice_id, &block) }
            end
            @mutex.synchronize(&block)
          end

          def lock_invoice(postgres, key, invoice_id)
            if invoice_id && postgres
              Database.query('SELECT "id" FROM "invoices" WHERE "id" = $1 FOR UPDATE', [invoice_id])
            elsif postgres
              Database.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key])
            else
              Database.query('UPDATE "invoices" SET "id" = "id" WHERE 1 = 0')
            end
            yield
          end
        end
      end
    end
  end
end
