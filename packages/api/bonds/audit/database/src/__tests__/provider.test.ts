import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AuditRecord, PaginatedResult } from '@molecule/api-audit'

vi.mock('@molecule/api-database', async (importOriginal) => {
  const store = {
    create: vi.fn().mockResolvedValue({ data: null, affected: 1 }),
    findMany: vi.fn().mockResolvedValue([]),
    count: vi.fn().mockResolvedValue(0),
  }
  return { ...(await importOriginal<Record<string, unknown>>()), ...(await store) }
})

import * as db from '@molecule/api-database'

import { createProvider } from '../provider.js'

const mockCreate = vi.mocked(db.create)
const mockFindMany = vi.mocked(db.findMany)
const mockCount = vi.mocked(db.count)

describe('database audit provider', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('uuid-1' as ReturnType<typeof crypto.randomUUID>)
  })

  describe('log', () => {
    it('should insert an audit entry into the database', async () => {
      const provider = createProvider()

      await provider.log({
        actor: 'user:1',
        action: 'create',
        resource: 'project',
        resourceId: 'proj-42',
        details: { name: 'My Project' },
        ip: '127.0.0.1',
        userAgent: 'Mozilla/5.0',
      })

      expect(mockCreate).toHaveBeenCalledWith('audit_log', {
        id: 'uuid-1',
        actor: 'user:1',
        action: 'create',
        resource: 'project',
        resource_id: 'proj-42',
        details: '{"name":"My Project"}',
        ip: '127.0.0.1',
        user_agent: 'Mozilla/5.0',
        timestamp: expect.any(String),
      })
    })

    it('should use custom table name from config', async () => {
      const provider = createProvider({ tableName: 'custom_audit' })

      await provider.log({ actor: 'user:1', action: 'login', resource: 'session' })

      expect(mockCreate).toHaveBeenCalledWith('custom_audit', expect.any(Object))
    })

    it('should store null for optional fields when not provided', async () => {
      const provider = createProvider()

      await provider.log({ actor: 'user:1', action: 'login', resource: 'session' })

      expect(mockCreate).toHaveBeenCalledWith(
        'audit_log',
        expect.objectContaining({
          resource_id: null,
          details: null,
          ip: null,
          user_agent: null,
        }),
      )
    })
  })

  describe('query', () => {
    it('should return paginated results', async () => {
      const row = {
        id: 'rec-1',
        actor: 'user:1',
        action: 'create',
        resource: 'project',
        resource_id: null,
        details: null,
        ip: null,
        user_agent: null,
        timestamp: '2025-01-01T00:00:00.000Z',
      }
      mockFindMany.mockResolvedValue([row])
      mockCount.mockResolvedValue(1)

      const provider = createProvider()
      const result: PaginatedResult<AuditRecord> = await provider.query({
        actor: 'user:1',
        page: 1,
        perPage: 10,
      })

      expect(result.data).toHaveLength(1)
      expect(result.data[0].id).toBe('rec-1')
      expect(result.data[0].actor).toBe('user:1')
      expect(result.data[0].timestamp).toBeInstanceOf(Date)
      expect(result.total).toBe(1)
      expect(result.page).toBe(1)
      expect(result.perPage).toBe(10)
      expect(result.totalPages).toBe(1)
    })

    it('should apply all query filters', async () => {
      mockFindMany.mockResolvedValue([])
      mockCount.mockResolvedValue(0)

      const provider = createProvider()
      const start = new Date('2025-01-01')
      const end = new Date('2025-12-31')

      await provider.query({
        actor: 'user:1',
        action: 'create',
        resource: 'project',
        resourceId: 'proj-42',
        startDate: start,
        endDate: end,
        page: 2,
        perPage: 5,
      })

      expect(mockFindMany).toHaveBeenCalledWith('audit_log', {
        where: [
          { field: 'actor', operator: '=', value: 'user:1' },
          { field: 'action', operator: '=', value: 'create' },
          { field: 'resource', operator: '=', value: 'project' },
          { field: 'resource_id', operator: '=', value: 'proj-42' },
          { field: 'timestamp', operator: '>=', value: start.toISOString() },
          { field: 'timestamp', operator: '<=', value: end.toISOString() },
        ],
        orderBy: [
          { field: 'timestamp', direction: 'desc' },
          { field: 'id', direction: 'desc' },
        ],
        limit: 5,
        offset: 5,
      })
    })

    it('should use default pagination when not specified', async () => {
      mockFindMany.mockResolvedValue([])
      mockCount.mockResolvedValue(0)

      const provider = createProvider()
      const result = await provider.query({})

      expect(result.page).toBe(1)
      expect(result.perPage).toBe(20)
      expect(mockFindMany).toHaveBeenCalledWith(
        'audit_log',
        expect.objectContaining({ limit: 20, offset: 0 }),
      )
    })

    it('should deserialize details JSON', async () => {
      mockFindMany.mockResolvedValue([
        {
          id: 'rec-1',
          actor: 'user:1',
          action: 'update',
          resource: 'project',
          resource_id: 'proj-42',
          details: '{"field":"name","old":"A","new":"B"}',
          ip: '10.0.0.1',
          user_agent: 'TestAgent',
          timestamp: '2025-06-15T12:00:00.000Z',
        },
      ])
      mockCount.mockResolvedValue(1)

      const provider = createProvider()
      const result = await provider.query({})

      expect(result.data[0].details).toEqual({ field: 'name', old: 'A', new: 'B' })
      expect(result.data[0].resourceId).toBe('proj-42')
      expect(result.data[0].ip).toBe('10.0.0.1')
      expect(result.data[0].userAgent).toBe('TestAgent')
    })
  })

  describe('export', () => {
    const sampleRow = {
      id: 'rec-1',
      actor: 'user:1',
      action: 'create',
      resource: 'project',
      resource_id: null,
      details: null,
      ip: null,
      user_agent: null,
      timestamp: '2025-01-01T00:00:00.000Z',
    }

    it('should export as JSON', async () => {
      mockFindMany.mockResolvedValue([sampleRow])

      const provider = createProvider()
      const buf = await provider.export({}, 'json')
      const parsed = JSON.parse(buf.toString()) as AuditRecord[]

      expect(parsed).toHaveLength(1)
      expect(parsed[0].id).toBe('rec-1')
    })

    it('should export as CSV', async () => {
      mockFindMany.mockResolvedValue([sampleRow])

      const provider = createProvider()
      const buf = await provider.export({}, 'csv')
      const csv = buf.toString()
      const lines = csv.split('\n')

      expect(lines[0]).toBe('id,actor,action,resource,resourceId,details,ip,userAgent,timestamp')
      expect(lines).toHaveLength(2)
      expect(lines[1]).toContain('rec-1')
      expect(lines[1]).toContain('user:1')
    })

    it('should escape CSV values containing commas and quotes', async () => {
      mockFindMany.mockResolvedValue([
        {
          ...sampleRow,
          details: '{"key":"value, with comma"}',
          user_agent: 'Agent "Special"',
        },
      ])

      const provider = createProvider()
      const buf = await provider.export({}, 'csv')
      const csv = buf.toString()

      expect(csv).toContain('"')
    })

    it('should neutralize CSV formula injection triggers (CWE-1236) including carriage return and round-trip RFC 4180 cells', async () => {
      const parseRfc4180 = (input: string): string[][] => {
        const rows: string[][] = []
        let row: string[] = []
        let cell = ''
        let inQuotes = false
        for (let i = 0; i < input.length; i += 1) {
          const ch = input[i]
          if (inQuotes) {
            if (ch === '"' && input[i + 1] === '"') {
              cell += '"'
              i += 1
            } else if (ch === '"') {
              inQuotes = false
            } else {
              cell += ch
            }
          } else if (ch === '"') {
            inQuotes = true
          } else if (ch === ',') {
            row.push(cell)
            cell = ''
          } else if (ch === '\n') {
            row.push(cell)
            rows.push(row)
            row = []
            cell = ''
          } else {
            cell += ch
          }
        }
        row.push(cell)
        rows.push(row)
        return rows
      }

      mockFindMany.mockResolvedValue([
        {
          ...sampleRow,
          actor: '=HYPERLINK("http://evil.example","click")',
          action: '+cmd|calc',
          resource: '-1+1',
          resource_id: '@SUM(A1:A10)',
          details: '{"note":"comma, \\"quote\\""}',
          ip: '-42',
          user_agent: '\t=IMPORTXML("http://evil.example","/")',
        },
        {
          ...sampleRow,
          id: 'rec-2',
          actor: '\r=1+1',
          action: 'export',
          resource: 'audit',
          resource_id: null,
          details: null,
          ip: '-3.14',
          user_agent: '\r+cmd|calc',
        },
      ])

      const provider = createProvider()
      const buf = await provider.export({}, 'csv')
      const csv = buf.toString('utf-8')
      const parsed = parseRfc4180(csv)

      expect(parsed).toHaveLength(3)
      expect(parsed[0]).toEqual([
        'id',
        'actor',
        'action',
        'resource',
        'resourceId',
        'details',
        'ip',
        'userAgent',
        'timestamp',
      ])

      const row1 = parsed[1]
      expect(row1).toHaveLength(9)
      expect(row1[1]).toBe(`'=HYPERLINK("http://evil.example","click")`)
      expect(row1[2]).toBe(`'+cmd|calc`)
      expect(row1[3]).toBe(`'-1+1`)
      expect(row1[4]).toBe(`'@SUM(A1:A10)`)
      expect(row1[5]).toBe('{"note":"comma, \\"quote\\""}')
      // Plain numeric string is not mangled
      expect(row1[6]).toBe('-42')
      expect(row1[7]).toBe(`'\t=IMPORTXML("http://evil.example","/")`)
      expect(row1[8]).toBe('2025-01-01T00:00:00.000Z')

      // Carriage-return prefix triggers neutralization AND RFC 4180 quoting.
      const row2 = parsed[2]
      expect(row2).toHaveLength(9)
      expect(row2[1]).toBe(`'\r=1+1`)
      expect(row2[6]).toBe('-3.14')
      expect(row2[7]).toBe(`'\r+cmd|calc`)
      expect(csv).toContain(`"'\r=1+1"`)
      expect(csv).toContain(`"'\r+cmd|calc"`)
    })

    it('should return empty results when no records match', async () => {
      mockFindMany.mockResolvedValue([])

      const provider = createProvider()

      const jsonBuf = await provider.export({}, 'json')
      expect(JSON.parse(jsonBuf.toString())).toEqual([])

      const csvBuf = await provider.export({}, 'csv')
      const csvLines = csvBuf.toString().split('\n')
      expect(csvLines).toHaveLength(1) // headers only
    })
  })
})
