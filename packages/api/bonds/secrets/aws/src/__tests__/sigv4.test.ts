/**
 * SigV4 signer tests. Expected signatures are AWS's published `get-vanilla`
 * test vector and values produced by the AWS SDK's own signer
 * (`@smithy/signature-v4` with `applyChecksum: false`) for the same inputs.
 */
import { describe, expect, it } from 'vitest'

import { encodeRfc3986, signAwsRequest } from '../sigv4.js'

const DATE = new Date('2015-08-30T12:36:00Z')
const EXAMPLE = {
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
}

/** The signature part of an Authorization header. */
function signatureOf(headers: Record<string, string>): string | undefined {
  return headers.Authorization?.split('Signature=')[1]
}

describe('signAwsRequest', () => {
  it("matches AWS's get-vanilla test vector", () => {
    const headers = signAwsRequest({
      method: 'GET',
      url: 'https://example.amazonaws.com/',
      headers: {},
      body: '',
      credentials: EXAMPLE,
      region: 'us-east-1',
      service: 'service',
      date: DATE,
    })
    expect(headers).toEqual({
      'X-Amz-Date': '20150830T123600Z',
      Authorization:
        'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ' +
        'SignedHeaders=host;x-amz-date, ' +
        'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    })
  })

  it('signs a Secrets Manager call with a session token like the AWS SDK', () => {
    const headers = signAwsRequest({
      method: 'POST',
      url: 'https://secretsmanager.eu-west-1.amazonaws.com/',
      headers: {
        'Content-Type': 'application/x-amz-json-1.1',
        'X-Amz-Target': 'secretsmanager.GetSecretValue',
      },
      body: JSON.stringify({ SecretId: 'myapp/prod/KEY' }),
      credentials: { ...EXAMPLE, sessionToken: 'IQoJb3JpZ2lu' + 'X2VjTOKEN' },
      region: 'eu-west-1',
      service: 'secretsmanager',
      date: DATE,
    })
    expect(headers['X-Amz-Security-Token']).toBe('IQoJb3JpZ2lu' + 'X2VjTOKEN')
    expect(headers['Content-Type']).toBe('application/x-amz-json-1.1')
    expect(headers.Authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/eu-west-1/secretsmanager/aws4_request, ' +
        'SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, ' +
        'Signature=36ce2d9d0e530ebc6809fa39ae44515e3eae075c94fecea7aa953cf3d90102a4',
    )
  })

  it('signs the host with its port and double-encodes path segments like the AWS SDK', () => {
    const headers = signAwsRequest({
      method: 'POST',
      url: 'http://localhost:4566/proxy%20path/sub/',
      headers: {
        'Content-Type': 'application/x-amz-json-1.1',
        'X-Amz-Target': 'secretsmanager.ListSecrets',
      },
      body: '{"MaxResults":1}',
      credentials: { accessKeyId: 'AKID2', secretAccessKey: 'secret2' },
      region: 'us-west-2',
      service: 'secretsmanager',
      date: DATE,
    })
    expect(headers['X-Amz-Security-Token']).toBeUndefined()
    expect(signatureOf(headers)).toBe(
      'ef9d357f8741be2955a8cf18e34bc4251268508e28293bf8fa1b572796b850cc',
    )
  })

  it('sorts query parameters and collapses header whitespace like the AWS SDK', () => {
    const headers = signAwsRequest({
      method: 'GET',
      url: 'https://example.amazonaws.com/?Param2=value2&Param1=value1&Param1=a%20b',
      headers: { 'My-Header1': '  a   b   c  ' },
      body: '',
      credentials: EXAMPLE,
      region: 'us-east-1',
      service: 'service',
      date: DATE,
    })
    expect(headers.Authorization).toContain('SignedHeaders=host;my-header1;x-amz-date,')
    expect(signatureOf(headers)).toBe(
      '31846ef187fd5b086f7706cee4b96e44f96fd5a5f9a66b84ed3de7de9955dc35',
    )
  })

  it('changes the signature when the body, time or secret key changes', () => {
    const base = {
      method: 'POST',
      url: 'https://secretsmanager.us-east-1.amazonaws.com/',
      headers: { 'X-Amz-Target': 'secretsmanager.GetSecretValue' },
      body: '{"SecretId":"A"}',
      credentials: EXAMPLE,
      region: 'us-east-1',
      service: 'secretsmanager',
      date: DATE,
    }
    const original = signatureOf(signAwsRequest(base))
    expect(signatureOf(signAwsRequest({ ...base, body: '{"SecretId":"B"}' }))).not.toBe(original)
    expect(
      signatureOf(signAwsRequest({ ...base, date: new Date('2015-08-30T12:36:01Z') })),
    ).not.toBe(original)
    expect(
      signatureOf(
        signAwsRequest({ ...base, credentials: { ...EXAMPLE, secretAccessKey: 'other' } }),
      ),
    ).not.toBe(original)
  })

  it('never places the secret access key in the headers', () => {
    const headers = signAwsRequest({
      method: 'POST',
      url: 'https://secretsmanager.us-east-1.amazonaws.com/',
      headers: {},
      body: '',
      credentials: EXAMPLE,
      region: 'us-east-1',
      service: 'secretsmanager',
      date: DATE,
    })
    expect(JSON.stringify(headers)).not.toContain(EXAMPLE.secretAccessKey)
  })
})

describe('encodeRfc3986', () => {
  it('keeps unreserved characters and percent-encodes the rest in uppercase', () => {
    expect(encodeRfc3986("AZaz09-_.~ !'()*/%")).toBe('AZaz09-_.~%20%21%27%28%29%2A%2F%25')
  })
})
