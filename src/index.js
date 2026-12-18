'use strict'
const express = require('express')
const mysql = require('mysql2/promise')
const { randomUUID } = require('node:crypto')
const http = require('node:http')
const app = express()
const web = 'qa-stack-1218-web'
const allowedOrigins = new Set(['https://' + web + '.agent99.cloud', 'https://' + web + '.app.agent99.cloud'])
const tag = 'stack-check-1218'
app.disable('x-powered-by')
app.get(['/', '/health','/ok'], (_, res) => res.json({service:'stack-node',ok:true}))
app.get('/api/health',async (req,res) => {
  if (allowedOrigins.has(req.headers.origin)) res.set('Access-Control-Allow-Origin', req.headers.origin)
  res.vary('Origin').set('Cache-Control','no-store')
  let db, check='configuration', engine='unknown'
  try {
    if (process.env.DB_HOST && process.env.DB_USER && process.env.DB_NAME && process.env.DB_PASSWORD) {
      check='connection'
      db=await mysql.createConnection({
        host:process.env.DB_HOST, port:Number(process.env.DB_PORT || 3306),
        user:process.env.DB_USER, database:process.env.DB_NAME, password:process.env.DB_PASSWORD,
        connectTimeout:5000, multipleStatements:false
      })
      const [rows]=await db.query({sql:"SELECT 1 AS ok, LOCATE('mariadb', LOWER(VERSION())) > 0 AS is_maria", timeout:5000})
      engine=Number(rows[0].is_maria)===1?'MariaDB':'MySQL'
      check=rows[0].ok===1?'ok':'unexpected'
    }
  } catch (err) {
    check=({ENOTFOUND:'dns',EAI_AGAIN:'dns',ECONNREFUSED:'refused',ETIMEDOUT:'timeout',ENETUNREACH:'route',
      EHOSTUNREACH:'route', ER_ACCESS_DENIED_ERROR:'authentication', ER_BAD_DB_ERROR:'database',
      ER_HOST_NOT_PRIVILEGED:'access',ER_NOT_SUPPORTED_AUTH_MODE:'driver',PROTOCOL_CONNECTION_LOST:'closed'})[err.code] || 'connection'
  } finally { db?.destroy() }
  res.status(check==='ok'?200:503).json({service:'stack-node',ok:check==='ok',check,engine,requestId:randomUUID()})
})
// Confirm the explicitly paired internal WEB alias without publishing network information.
app.get('/api/peer',(_,res)=>{
  res.set('Cache-Control','no-store')
  const done=ok=>{if(!res.headersSent) res.status(ok?200:503).json({ok,peer:'stack-web'})}
  const req=http.get({hostname:web,port:80,path:'/qa-marker.txt',headers:{Connection:'close'},
    signal:AbortSignal.timeout(4500)},r=>{
    let body=''
    r.on('data',chunk=>{body+=chunk; if(body.length>256)r.destroy()})
    r.on('end',()=>done(r.statusCode===200 && body.trim()===tag))
    r.on('close',()=>{if(!r.complete)done(false)})
    r.on('error',()=>done(false))
  })
  req.on('error',()=>done(false))
})
app.listen(Number(process.env.APP_PORT || process.env.PORT || 80),'0.0.0.0')
