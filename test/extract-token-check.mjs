import assert from 'node:assert'
import fs from 'node:fs'
const { extractToken } = await import('../src/web.ts')
const { token } = JSON.parse(fs.readFileSync(new URL('../../.teleagent-probe/token.txt', import.meta.url), 'utf8'))
// 用真 token 构造三种粘贴形态 + 一条用户的真实 cURL 形状（cookie 里同时有 operationToken/x-token/operToken）
const cookieBlob = `UM_distinctid=1a1; cna=ab; operationToken=${token}; operToken=eyJhbGciOiJIUzI1NiJ9.eyJqd3RJbmZvSWQiOiJ4In0.c2ln; x-token=${token}`
const curlBlob = `curl --url 'https://agent.teleai.com.cn/console/api/user/permissions' \\\n  -b '${cookieBlob}' \\\n  -H 'authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjE3OTU3MDU0NzAsImlzcyI6IlNFTEZfSE9TVEVEIn0.louTLELo94uYKleGxYDYNDAluVd3LxOktEcqUlMRsVE' \\\n  -H 'ops-tenant-id: 8cb09225-e612-47c1-8147-647126ae30c8'`
const headerLine = "x-token: " + token
const cases = [
  ['bare token', token, token],
  ['cookie string', cookieBlob, token],
  ['full cURL (cookie + wrong Bearer JWT inside)', curlBlob, token],
  ['header line', headerLine, token],
]
let pass = 0, fail = 0
for (const [name, input, expected] of cases) {
  try { assert.strictEqual(extractToken(input), expected); console.log('  ok  ' + name); pass++ }
  catch (e) { console.log('  FAIL ' + name + ': got ' + extractToken(input)?.slice(0, 40)); fail++ }
}
try { assert.strictEqual(extractToken('没有任何 token 的文本'), undefined); console.log('  ok  negative: no token'); pass++ } catch (e) { console.log('  FAIL negative'); fail++ }
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
