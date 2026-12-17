/**
 * Tests for the linear-time SNS XML reader.
 */
import { describe, expect, it } from 'vitest'

import {
  decodeXmlEntities,
  parseErrorResponse,
  parsePublishMessageId,
  readXmlText,
} from '../xml.js'

/** A real-shaped SNS `Publish` success body. */
const PUBLISH_RESPONSE = `<?xml version="1.0"?>
<PublishResponse xmlns="https://sns.amazonaws.com/doc/2010-03-31/">
  <PublishResult>
    <MessageId>567910cd-659e-55d4-8ccb-5aaf14679dc0</MessageId>
  </PublishResult>
  <ResponseMetadata>
    <RequestId>d74b8436-ae13-5ab4-a9ff-ce54dfea72a0</RequestId>
  </ResponseMetadata>
</PublishResponse>`

/** A real-shaped SNS error body. */
const ERROR_RESPONSE = `<ErrorResponse xmlns="https://sns.amazonaws.com/doc/2010-03-31/">
  <Error>
    <Type>Sender</Type>
    <Code>InvalidParameter</Code>
    <Message>Invalid parameter: PhoneNumber &amp; &quot;Message&quot; &lt;bad&gt; &#39;x&#x27;</Message>
  </Error>
  <RequestId>9b5a6c1e-1111-2222-3333-444455556666</RequestId>
</ErrorResponse>`

describe('parsePublishMessageId', () => {
  it('reads the MessageId of a PublishResponse', () => {
    expect(parsePublishMessageId(PUBLISH_RESPONSE)).toBe('567910cd-659e-55d4-8ccb-5aaf14679dc0')
  })

  it('returns undefined for bodies that are not a publish response', () => {
    expect(parsePublishMessageId('')).toBeUndefined()
    expect(parsePublishMessageId('<html><body>Bad gateway</body></html>')).toBeUndefined()
    expect(parsePublishMessageId(ERROR_RESPONSE)).toBeUndefined()
    expect(parsePublishMessageId('{"MessageId":"abc"}')).toBeUndefined()
  })

  it('returns undefined for an empty, self-closing or unclosed MessageId', () => {
    expect(
      parsePublishMessageId(
        '<PublishResponse><PublishResult><MessageId> </MessageId></PublishResult></PublishResponse>',
      ),
    ).toBeUndefined()
    expect(
      parsePublishMessageId(
        '<PublishResponse><PublishResult><MessageId/></PublishResult></PublishResponse>',
      ),
    ).toBeUndefined()
    expect(parsePublishMessageId('<PublishResponse><PublishResult><MessageId>abc')).toBeUndefined()
  })

  it('ignores a MessageId outside PublishResult', () => {
    expect(
      parsePublishMessageId(
        '<PublishResponse><MessageId>outside</MessageId><PublishResult></PublishResult></PublishResponse>',
      ),
    ).toBeUndefined()
  })
})

describe('readXmlText', () => {
  it('skips elements whose names only share a prefix', () => {
    expect(
      readXmlText('<Root><MessageIdX>no</MessageIdX><MessageId>yes</MessageId></Root>', [
        'Root',
        'MessageId',
      ]),
    ).toBe('yes')
  })

  it('accepts start tags with attributes', () => {
    expect(readXmlText('<Root a="1"><Leaf\n b="2">v</Leaf></Root>', ['Root', 'Leaf'])).toBe('v')
  })

  it('does not read past the enclosing element', () => {
    expect(readXmlText('<A><B>1</B></A><C>2</C>', ['A', 'C'])).toBeUndefined()
  })

  it('stays linear on hostile input', () => {
    const hostile = [
      '<MessageIdX'.repeat(50_000),
      `<PublishResponse>${'<'.repeat(200_000)}`,
      `<PublishResponse><PublishResult><MessageId>${'a'.repeat(500_000)}`,
      '&#1'.repeat(100_000),
    ]
    const started = performance.now()
    for (const body of hostile) {
      expect(parsePublishMessageId(body)).toBeUndefined()
      expect(parseErrorResponse(body)).toBeUndefined()
    }
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})

describe('decodeXmlEntities', () => {
  it('decodes predefined and numeric entities', () => {
    expect(decodeXmlEntities('&amp;&lt;&gt;&quot;&apos;&#65;&#x42;')).toBe(`&<>"'AB`)
  })

  it('keeps unknown and out-of-range references verbatim', () => {
    expect(decodeXmlEntities('&nbsp; &#x110000; &#9999999; & plain')).toBe(
      '&nbsp; &#x110000; &#9999999; & plain',
    )
  })

  it('returns text without entities unchanged', () => {
    expect(decodeXmlEntities('plain text')).toBe('plain text')
  })
})

describe('parseErrorResponse', () => {
  it('reads every field of an SNS ErrorResponse', () => {
    expect(parseErrorResponse(ERROR_RESPONSE)).toEqual({
      type: 'Sender',
      code: 'InvalidParameter',
      message: `Invalid parameter: PhoneNumber & "Message" <bad> 'x'`,
      requestId: '9b5a6c1e-1111-2222-3333-444455556666',
    })
  })

  it('returns only the fields present', () => {
    expect(
      parseErrorResponse('<ErrorResponse><Error><Code>Throttling</Code></Error></ErrorResponse>'),
    ).toEqual({
      code: 'Throttling',
    })
  })

  it('returns undefined when there is no Error code or message', () => {
    expect(parseErrorResponse('')).toBeUndefined()
    expect(parseErrorResponse('<ErrorResponse><Error></Error></ErrorResponse>')).toBeUndefined()
    expect(parseErrorResponse('Service Unavailable')).toBeUndefined()
  })
})
