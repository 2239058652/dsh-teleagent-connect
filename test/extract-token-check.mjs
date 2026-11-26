import assert from 'node:assert/strict'
import { extractToken } from '../src/web.ts'

const token = 'testTenant:eyJhbGciOiJub25lIn0.eyJzdWIiOiJmaXh0dXJlIn0.testSignature'
const other = 'otherTenant:eyJhbGciOiJub25lIn0.eyJzdWIiOiJvdGhlciJ9.otherSignature'
const cookie = `operationToken=${other}; x-token=${token}`
const cases = [
  ['bare', `  ${token}  `, token],
  ['cookie with unrelated token first', cookie, token],
  ['curl with cookie and unrelated bearer', `curl 'https://example.invalid' -b '${cookie}' -H 'Authorization: Bearer ${other}'`, token],
  ['curl explicit header overrides cookie', `curl 'https://example.invalid' -b 'x-token=${other}' -H 'X-Token: ${token}'`, token],
  ['header line', `X-Token: ${token}`, token],
  ['unsupported unrelated field', `operationToken=${other}`, undefined],
  ['no token', '没有任何 token 的文本', undefined],
]
for (const [name, input, expected] of cases) assert.equal(extractToken(input), expected, name)
console.log(`${cases.length} token parsing checks passed`)
