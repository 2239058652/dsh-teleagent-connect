const { extractTraffic } = await import('../src/web.ts')
const curl = [
  "curl --url 'https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions' \\",
  "  -b 'UM_distinctid=1a192408; cna=ab07; operationToken=Em9xR4:eyJabc.def.ghi; x-token=Em9xR4:eyJabc.def.ghi; sensorsdata2015jssdkcross=%7B%7D' \\",
  "  -H 'user-agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36' \\",
  "  -H 'x-app-version: 3.1.0-rc.1' \\",
  "  -H 'x-superagent-device-id: 01a18e61-fb78-7f2c-a01f-4cac250859f5' \\",
  "  -H 'x-teleai-client-type: web'",
].join('\n')
const t = extractTraffic(curl)
console.log('cookies 数量:', Object.keys(t.cookies ?? {}).length)
console.log('cookie 名:', Object.keys(t.cookies ?? {}).join(', '))
console.log('deviceId:', t.deviceId)
console.log('installId:', t.installId ?? '(未提供)')
console.log('userAgent:', (t.userAgent ?? '').slice(0, 50) + '…')
console.log('appVersion:', t.appVersion)
