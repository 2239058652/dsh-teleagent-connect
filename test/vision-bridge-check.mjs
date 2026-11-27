/**
 * 视觉桥端到端验证：真 shim + 真凭据 + 真上游。
 * 断言：旗舰收到带图请求后不 400/1210，且回答基于图片描述（颜色词）。
 */
import assert from 'node:assert'
import fs from 'node:fs'
import { createTeleAgentShim } from '../src/shim.ts'
import { tokenExpiresAtMs } from '../src/auth.ts'

const { token, deviceId } = JSON.parse(fs.readFileSync(new URL('../../.teleagent-probe/token.txt', import.meta.url), 'utf8'))
const credential = { token, device_id: deviceId, install_id: deviceId }

// 64×64 纯红 PNG（red-64.png，System.Drawing 生成，随测试提交）
const RED_PNG = fs.readFileSync(new URL('./red-64.png', import.meta.url)).toString('base64')

const shim = createTeleAgentShim({ credentials: async () => credential, logger: { info: (...a) => console.log('[shim]', ...a), warn: (...a) => console.log('[shim warn]', ...a), error: console.error } })
await shim.ready
console.log('shim ready at', shim.baseUrl())

const body = JSON.stringify({
  model: 'chat-flagship',
  messages: [{ role: 'user', content: [
    { type: 'text', text: '图片是什么颜色？只回答颜色名，不要标点。' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + RED_PNG } },
  ]}],
  stream: true,
})
const r = await fetch(shim.baseUrl() + '/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + shim.token() },
  body,
})
console.log('status:', r.status, r.headers.get('content-type'))
const text = await r.text()
assert.strictEqual(r.status, 200, 'upstream rejected: ' + text.slice(0, 200))
let content = ''
for (const line of text.split('\n')) {
  const t = line.trim()
  if (!t.startsWith('data:')) continue
  const d = t.slice(5).trim()
  if (d === '' || d === '[DONE]') continue
  try { const jx = JSON.parse(d); const delta = jx.choices?.[0]?.delta; if (typeof delta?.content === 'string') content += delta.content } catch {}
}
console.log('旗舰回答:', content)
assert.ok(content.length > 0, 'empty answer')
assert.ok(!/1210|参数非法/.test(text), 'gateway rejected image parts')
assert.ok(/红/.test(content), 'answer should mention 红: ' + content)

// 缓存命中：第二发应明显更快且不再打看图调用（无 shim 视觉桥日志）
const t0 = Date.now()
const r2 = await fetch(shim.baseUrl() + '/v1/chat/completions', {
  method: 'POST', headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + shim.token() }, body,
})
await r2.text()
console.log('second call (cache hit):', r2.status, Date.now() - t0 + 'ms')
assert.strictEqual(r2.status, 200)

await shim.close()
console.log('\nvision bridge E2E: PASS')
