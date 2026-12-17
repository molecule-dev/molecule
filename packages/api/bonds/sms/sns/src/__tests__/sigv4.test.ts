/**
 * AWS Signature Version 4 signer tests.
 *
 * The expected signatures come from AWS's published SigV4 examples and, for
 * the SNS `Publish` shapes this bond sends, from the AWS SDK's own signer
 * (`@smithy/signature-v4`) run on identical input.
 */
import { describe, expect, it } from 'vitest'

import {
  AWS_SIGV4_ALGORITHM,
  deriveSigningKey,
  encodeRfc3986,
  signAwsRequest,
  toAmzDate,
} from '../sigv4.js'

/** AWS's documented example access key. */
const ACCESS_KEY_ID = 'AKIDEXAMPLE'

/** AWS's documented example secret key. */
const SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'

/** The `Publish` body the SDK-derived vectors were signed over. */
const PUBLISH_BODY = `Action=Publish&Version=2010-03-31&PhoneNumber=%2B15551234567&Message=${encodeRfc3986(
  `Hello ${String.fromCodePoint(0x2713)} 'x'`,
)}`

/** Form content type the bond signs. */
const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded; charset=utf-8'

describe('encodeRfc3986', () => {
  it('leaves unreserved characters alone and encodes everything else with uppercase hex', () => {
    expect(encodeRfc3986('AZaz09-_.~')).toBe('AZaz09-_.~')
    expect(encodeRfc3986(" !'()*+/=&")).toBe('%20%21%27%28%29%2A%2B%2F%3D%26')
    expect(encodeRfc3986(String.fromCodePoint(0x2713))).toBe('%E2%9C%93')
  })

  it('throws on an unpaired surrogate', () => {
    expect(() => encodeRfc3986(String.fromCharCode(0xd800))).toThrow(URIError)
  })
})

describe('toAmzDate', () => {
  it('formats the basic ISO 8601 UTC timestamp without milliseconds', () => {
    expect(toAmzDate(new Date('2015-08-30T12:36:00.000Z'))).toBe('20150830T123600Z')
    expect(toAmzDate(new Date('2026-12-17T10:20:30.456Z'))).toBe('20261217T102030Z')
  })
})

describe('deriveSigningKey', () => {
  it('matches the AWS documentation example', () => {
    expect(
      deriveSigningKey(SECRET_ACCESS_KEY, '20120215', 'us-east-1', 'iam').toString('hex'),
    ).toBe('f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d')
  })
})

describe('signAwsRequest', () => {
  it('matches the AWS SigV4 test suite "get-vanilla" case', () => {
    const headers = signAwsRequest({
      method: 'GET',
      url: new URL('https://example.amazonaws.com/'),
      headers: {},
      body: '',
      region: 'us-east-1',
      service: 'service',
      credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
      date: new Date('2015-08-30T12:36:00Z'),
    })

    expect(headers).toEqual({
      'X-Amz-Date': '20150830T123600Z',
      Authorization:
        'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ' +
        'SignedHeaders=host;x-amz-date, ' +
        'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    })
  })

  it('matches the AWS documentation IAM ListUsers example (query string + content-type)', () => {
    const headers = signAwsRequest({
      method: 'GET',
      url: new URL('https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08'),
      headers: { 'Content-Type': FORM_CONTENT_TYPE },
      body: '',
      region: 'us-east-1',
      service: 'iam',
      credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
      date: new Date('2015-08-30T12:36:00Z'),
    })

    expect(headers.Authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, ' +
        'SignedHeaders=content-type;host;x-amz-date, ' +
        'Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7',
    )
  })

  it('signs an SNS Publish POST exactly as the AWS SDK signer does', () => {
    const headers = signAwsRequest({
      method: 'POST',
      url: new URL('https://sns.us-east-1.amazonaws.com/'),
      headers: { 'Content-Type': FORM_CONTENT_TYPE },
      body: PUBLISH_BODY,
      region: 'us-east-1',
      service: 'sns',
      credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
      date: new Date('2026-12-17T10:20:30.456Z'),
    })

    expect(headers).toEqual({
      'Content-Type': FORM_CONTENT_TYPE,
      'X-Amz-Date': '20261217T102030Z',
      Authorization:
        'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261217/us-east-1/sns/aws4_request, ' +
        'SignedHeaders=content-type;host;x-amz-date, ' +
        'Signature=c17d42598c881db67c27e5b8a7936ca6a332a294212b38ce82e6faff339cff20',
    })
  })

  it('signs and returns the session token for temporary credentials', () => {
    const headers = signAwsRequest({
      method: 'POST',
      url: new URL('https://sns.eu-west-1.amazonaws.com/'),
      headers: { 'Content-Type': FORM_CONTENT_TYPE },
      body: PUBLISH_BODY,
      region: 'eu-west-1',
      service: 'sns',
      credentials: {
        accessKeyId: ACCESS_KEY_ID,
        secretAccessKey: SECRET_ACCESS_KEY,
        sessionToken: 'FQoGZXIvYXdzE//token+/=',
      },
      date: new Date('2026-12-17T10:20:30.456Z'),
    })

    expect(headers['X-Amz-Security-Token']).toBe('FQoGZXIvYXdzE//token+/=')
    expect(headers.Authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261217/eu-west-1/sns/aws4_request, ' +
        'SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, ' +
        'Signature=d4b16c27a9765ae7a7597c182c72c032d907f476504830ac62e94ed61dded8cf',
    )
  })

  it('signs a non-default port as part of the host (LocalStack-style endpoint)', () => {
    const headers = signAwsRequest({
      method: 'POST',
      url: new URL('http://localhost:4566/'),
      headers: { 'Content-Type': FORM_CONTENT_TYPE },
      body: PUBLISH_BODY,
      region: 'us-east-1',
      service: 'sns',
      credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
      date: new Date('2026-12-17T10:20:30.456Z'),
    })

    expect(headers.Authorization).toContain(
      'Signature=074530e7d10ed0e449b125dfc223feda0af0e3010d82d09f8dda73b38dc56309',
    )
    expect(headers).not.toHaveProperty('host')
    expect(headers).not.toHaveProperty('Host')
  })

  it('double-encodes path segments and sorts a multi-value query like the AWS SDK', () => {
    const headers = signAwsRequest({
      method: 'POST',
      url: new URL('https://example.com/a b/c%2Fd?z=1&a=2&a=1&sp=x y'),
      headers: { 'Content-Type': FORM_CONTENT_TYPE },
      body: PUBLISH_BODY,
      region: 'us-west-2',
      service: 'sns',
      credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
      date: new Date('2026-12-17T10:20:30.456Z'),
    })

    expect(headers.Authorization).toContain(
      'Signature=4fddafa4b29200908e7be3ab578132e18283c93682697d3f192a171c58cdd215',
    )
  })

  it('changes the signature when the body changes', () => {
    const sign = (body: string): string =>
      signAwsRequest({
        method: 'POST',
        url: new URL('https://sns.us-east-1.amazonaws.com/'),
        headers: { 'Content-Type': FORM_CONTENT_TYPE },
        body,
        region: 'us-east-1',
        service: 'sns',
        credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
        date: new Date('2026-12-17T10:20:30Z'),
      }).Authorization ?? ''

    expect(sign('Message=a')).not.toBe(sign('Message=b'))
    expect(sign('Message=a').startsWith(`${AWS_SIGV4_ALGORITHM} `)).toBe(true)
  })

  it('defaults the signing time to now', () => {
    const before = toAmzDate(new Date())
    const headers = signAwsRequest({
      method: 'POST',
      url: new URL('https://sns.us-east-1.amazonaws.com/'),
      headers: {},
      body: '',
      region: 'us-east-1',
      service: 'sns',
      credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
    })
    const after = toAmzDate(new Date())

    expect(headers['X-Amz-Date'] >= before && headers['X-Amz-Date'] <= after).toBe(true)
  })
})
