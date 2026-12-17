'use strict'
const http = require('node:http')
const https = require('node:https')
const tls = require('node:tls')
const { randomUUID } = require('node:crypto')

const service = 'api-server-traffic-20261217'
const host = 'registry.npmjs.org'
let reading
let attempts = 0

// Use the deployment's egress policy. No client-supplied destinations or headers.
function ping() {
  const endpoint = process.env.HTTPS_PROXY || process.env.https_proxy
  if (!endpoint) throw new Error('proxy-unconfigured')
  const proxy = new URL(endpoint)
  const transport = proxy.protocol === 'https:' ? https : http
  if (!['http:', 'https:'].includes(proxy.protocol)) throw new Error('proxy-scheme')
  const headers = { Host: host + ':443' }
  if (proxy.username || proxy.password) {
    const login = decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password)
    headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(login).toString('base64')
  }
  return new Promise(resolve => {
    const id = randomUUID()
    const started = Date.now()
    const req = transport.request({hostname:proxy.hostname, port:proxy.port || (transport===https?443:80),
      method:'CONNECT', path:host + ':443', headers, agent:false})
    let socket, outbound, done = false
    const timer = setTimeout(() => finish({error:'timeout'}), 11000)
    function finish(result) {
      if (done) return
      done = true
      clearTimeout(timer)
      outbound?.destroy()
      socket?.destroy()
      req.destroy()
      resolve({id, api:host + '/-/ping', at:new Date(started).toISOString(), elapsedMs:Date.now()-started, ...result})
    }
    req.on('error', () => finish({error:'proxy-connect'}))
    req.on('connect', (r, tunnel, head) => {
      socket = tunnel
      tunnel.on('error', () => finish({error:'proxy-socket'}))
      if (r.statusCode !== 200 || head.length) return finish({error:'proxy-response', status:r.statusCode})
      // Validate the public registry certificate, then close this single connection.
      const agent = new https.Agent({keepAlive:false})
      agent.createConnection = () => tls.connect({socket:tunnel, servername:host, rejectUnauthorized:true})
      outbound = https.get({hostname:host, path:'/-/ping', agent, headers:{Accept:'application/json', Connection:'close'}}, res => {
        let bytes = 0
        res.on('data', chunk => { bytes += chunk.length; if (bytes > 65536) finish({error:'response-limit'}) })
        res.on('error', () => finish({error:'response'}))
        res.on('end', () => finish({ok:res.statusCode===200, status:res.statusCode, bytes}))
      })
      outbound.on('error', () => finish({error:'upstream'}))
    })
    req.end()
  })
}

http.createServer(async (req,res) => {
  const send = (code, value) => {
    const body = JSON.stringify({service,...value})
    res.writeHead(code, {'Content-Type':'application/json','Cache-Control':'no-store','Content-Length':Buffer.byteLength(body)})
    res.end(body)
  }
  if (['GET','HEAD'].includes(req.method) && ['/', '/ok','/health'].includes(req.url)) return send(200,{ok:true})
  if (req.url !== '/qa/registry') return send(404,{ok:false})
  if (req.method === 'POST' && !reading && attempts < 2) {
    attempts++
    try { reading = ping() } catch { return send(503,{ok:false,error:'proxy-config'}) }
  }
  if (!reading) return send(405,{ok:false})
  const result = await reading
  if (!result.ok) reading = undefined
  send(result.ok ? 200 : 502, result)
}).listen(Number(process.env.APP_PORT || process.env.PORT || 80),'0.0.0.0')
