/**
 * Tests for the AWS Signature Version 4 signer.
 *
 * The expected signatures are fixed vectors: `get-vanilla` from the AWS SigV4
 * test suite, and two Bedrock Converse requests whose signatures were
 * produced by the AWS SDK's own signer (`@smithy/signature-v4` 5.7.6) for the
 * same inputs.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { signAwsRequest } from '../sigv4.js'
import { converseUrl } from '../transport.js'
import { TEST_ACCESS_KEY_ID, TEST_SECRET_ACCESS_KEY } from './helpers.js'

const credentials = { accessKeyId: TEST_ACCESS_KEY_ID, secretAccessKey: TEST_SECRET_ACCESS_KEY }
const bedrockDate = new Date('2026-12-17T10:20:30.456Z')
const bedrockBody = JSON.stringify({
  messages: [{ role: 'user', content: [{ text: 'héllo  world' }] }],
})

describe('signAwsRequest', () => {
  it('matches the AWS SigV4 test suite get-vanilla vector', () => {
    const headers = signAwsRequest(
      { method: 'GET', url: 'https://example.amazonaws.com/', headers: {}, body: '' },
      {
        credentials,
        region: 'us-east-1',
        service: 'service',
        date: new Date('2015-08-30T12:36:00Z'),
      },
    )

    expect(headers['x-amz-date']).toBe('20150830T123600Z')
    expect(headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ' +
        'SignedHeaders=host;x-amz-date, ' +
        'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    )
  })

  it('matches the AWS SDK signer for a Converse request (model id with ":")', () => {
    const headers = signAwsRequest(
      {
        method: 'POST',
        url: converseUrl(
          'https://bedrock-runtime.us-east-1.amazonaws.com',
          'amazon.nova-lite-v1:0',
          true,
        ),
        headers: { 'content-type': 'application/json', 'x-mol-request-id': 'r-1' },
        body: bedrockBody,
      },
      { credentials, region: 'us-east-1', service: 'bedrock', date: bedrockDate },
    )

    expect(headers).toEqual({
      'content-type': 'application/json',
      'x-mol-request-id': 'r-1',
      'x-amz-date': '20261217T102030Z',
      authorization:
        'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261217/us-east-1/bedrock/aws4_request, ' +
        'SignedHeaders=content-type;host;x-amz-date;x-mol-request-id, ' +
        'Signature=ad220f1fcc6429d40d2e11357b5d6c9b7a47e249fb2daaa7e83bb2115212133d',
    })
  })

  it('matches the AWS SDK signer for an inference-profile ARN with a session token', () => {
    const headers = signAwsRequest(
      {
        method: 'POST',
        url: converseUrl(
          'https://bedrock-runtime.us-west-2.amazonaws.com',
          'arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.amazon.nova-pro-v1:0',
          true,
        ),
        headers: { 'Content-Type': 'application/json', 'x-mol-request-id': 'r-1' },
        body: bedrockBody,
      },
      {
        credentials: {
          ...credentials,
          sessionToken: 'IQoJb3JpZ2lu' + 'X2VjEXAMPLE/token+with=chars',
        },
        region: 'us-west-2',
        service: 'bedrock',
        date: bedrockDate,
      },
    )

    expect(headers['x-amz-security-token']).toBe('IQoJb3JpZ2lu' + 'X2VjEXAMPLE/token+with=chars')
    expect(headers['content-type']).toBe('application/json')
    expect(headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261217/us-west-2/bedrock/aws4_request, ' +
        'SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-mol-request-id, ' +
        'Signature=01ba58e1d33557c02081cc719c6ee9b56a1848e66607e0ea91a402426bb06415',
    )
  })

  it('does not send a host header (fetch sets it) but signs it', () => {
    const headers = signAwsRequest(
      {
        method: 'POST',
        url: 'https://bedrock-runtime.us-east-1.amazonaws.com/x',
        headers: {},
        body: '',
      },
      { credentials, region: 'us-east-1', service: 'bedrock', date: bedrockDate },
    )
    expect(headers.host).toBeUndefined()
    expect(headers.authorization).toContain('SignedHeaders=host;x-amz-date,')
  })

  it('canonicalizes the query string: order-independent, value-sensitive', () => {
    const sign = (url: string): string =>
      signAwsRequest(
        { method: 'GET', url, headers: {}, body: '' },
        { credentials, region: 'us-east-1', service: 'service', date: bedrockDate },
      ).authorization

    expect(sign('https://example.amazonaws.com/?b=2&a=1')).toBe(
      sign('https://example.amazonaws.com/?a=1&b=2'),
    )
    expect(sign('https://example.amazonaws.com/?a=1&a=0')).toBe(
      sign('https://example.amazonaws.com/?a=0&a=1'),
    )
    expect(sign('https://example.amazonaws.com/?a=2&b=1')).not.toBe(
      sign('https://example.amazonaws.com/?a=1&b=2'),
    )
    expect(sign('https://example.amazonaws.com/?a=1')).not.toBe(
      sign('https://example.amazonaws.com/'),
    )
  })

  it('trims header values and collapses inner whitespace before signing', () => {
    const sign = (value: string): string =>
      signAwsRequest(
        {
          method: 'GET',
          url: 'https://example.amazonaws.com/',
          headers: { 'x-custom': value },
          body: '',
        },
        { credentials, region: 'us-east-1', service: 'service', date: bedrockDate },
      ).authorization

    expect(sign('  a   b  ')).toBe(sign('a b'))
    expect(sign('a b')).not.toBe(sign('ab'))
  })

  it('signs the body, path, region and secret', () => {
    const base = {
      method: 'POST',
      url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/m/converse',
      headers: {},
      body: '{}',
    }
    const options = { credentials, region: 'us-east-1', service: 'bedrock', date: bedrockDate }
    const reference = signAwsRequest(base, options).authorization

    expect(signAwsRequest({ ...base, body: '{ }' }, options).authorization).not.toBe(reference)
    expect(signAwsRequest({ ...base, url: `${base.url}-stream` }, options).authorization).not.toBe(
      reference,
    )
    expect(signAwsRequest(base, { ...options, region: 'us-west-2' }).authorization).not.toBe(
      reference,
    )
    expect(
      signAwsRequest(base, {
        ...options,
        credentials: { ...credentials, secretAccessKey: 'other' },
      }).authorization,
    ).not.toBe(reference)
    expect(signAwsRequest(base, options).authorization).toBe(reference)
  })

  it('uses the current time when no date is given', () => {
    const before = new Date().toISOString().slice(0, 10).replace(/-/g, '')
    const headers = signAwsRequest(
      { method: 'GET', url: 'https://example.amazonaws.com/', headers: {}, body: '' },
      { credentials, region: 'us-east-1', service: 'service' },
    )
    expect(headers['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/)
    expect(headers['x-amz-date'].slice(0, 8) >= before).toBe(true)
  })
})
