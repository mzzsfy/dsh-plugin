import { tracingChannel } from 'node:diagnostics_channel'
import { isMainThread } from 'node:worker_threads'

// 只观测本次子进程真实绑定的地址。端口在预检后被抢占时，父进程不会向占用者发请求。
if (isMainThread && process.send) {
  const listen = tracingChannel('net.server.listen')
  listen.asyncEnd.subscribe(({ server }) => {
    const address = server.address()
    if (address?.address === '127.0.0.1' && address.port === Number(process.argv.at(-1))) {
      process.send({ type: 'bound', port: address.port })
      server.once('close', () => process.connected && process.send({ type: 'closed', port: address.port }))
    }
  })
  listen.error.subscribe(({ error }) => {
    if (error?.code === 'EADDRINUSE') process.send({ type: 'busy', port: error.port })
  })
  process.once('disconnect', () => process.exit(1))
}
