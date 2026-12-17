'use strict'
const http = require('node:http')
const https = require('node:https')
const tls = require('node:tls')
const { randomUUID } = require('node:crypto')

const service = 'api-server-traffic-20261217'
const host = 'registry.npmjs.org'
// QA service 303: a bounded native HTTPS measurement for the approved npm endpoint.
const until = Date.parse('2026-12-17T15:50:00Z')
let lastBucket, directResult, calls = 0
function directPing() {
  return new Promise(resolve => {
    const started=Date.now(), id=randomUUID()
    const finish = result => resolve({id,at:new Date(started).toISOString(),elapsedMs:Date.now()-started,
      api:host+'/-/ping',...result})
    const req=https.get({hostname:host, port:443, path:'/-/ping', agent:false,
      rejectUnauthorized:true, signal:AbortSignal.timeout(10000),
      headers:{Accept:'application/json',Connection:'close'}}, res => {
      let bytes=0
      const secure=res.socket.authorized && res.socket.servername===host
      res.on('data', chunk=>{bytes+=chunk.length; if(bytes>65536) req.destroy(new Error('limit'))})
      res.on('error',()=>finish({ok:false,error:'response'}))
      res.on('end',()=>finish({ok:secure && res.statusCode===200,status:res.statusCode,bytes}))
    })
    req.on('error',err=>finish({ok:false,error:['ENETUNREACH','EHOSTUNREACH','ENOTFOUND','EAI_AGAIN','ECONNRESET','ECONNREFUSED','ETIMEDOUT','ABORT_ERR'].includes(err.code)?err.code:'transport'}))
  })
}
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
  if (['GET','HEAD'].includes(req.method) && ['/', '/ok','/health'].includes(req.url)) return send(200,{ok:true,directQA:Date.now()<until})
  if (req.url === '/qa/direct' && Date.now() < until) {
    const bucket=Math.floor(Date.now()/600000)
    if (req.method === 'POST' && calls < 2 && lastBucket !== bucket) {
      calls++
      lastBucket=bucket
      directResult=directPing()
    }
    if (!directResult) return send(405,{ok:false})
    const result=await directResult
    return send(result.ok ? 200 : 502,result)
  }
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
