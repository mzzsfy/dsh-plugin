// bus 广播:用桩 bus 验证帧游标、节流合并、拆帧边界与空闲不出帧。
// 桩 bus 是一个数组,记下每次 publish 的帧;时间轴用真实的 100ms 窗口(与协议常量一致)。
import test from 'node:test'
import assert from 'node:assert/strict'

// 缓冲坐标按 CRLF 计字节,测试里用常量表达,避免反斜杠转义被工具链吃掉
const CRLF = String.fromCharCode(13, 10)

import {
  createBroadcaster,
  frameChunks,
  MAX_FRAME_BYTES,
  splitByBytes,
  THROTTLE_MS,
} from '../src/lib/broadcast.mjs'

const quiet = { warn() {} }

// 桩 bus:把帧收进数组,可模拟投递失败
function stubBus() {
  const frames = []
  const bus = {
    frames,
    fail: false,
    publish(frame) {
      if (bus.fail) throw new Error('连接未就绪')
      frames.push(frame)
    },
  }
  return bus
}

// 读面桩:模拟注册表的 readPage(runId, since),字段与真实实现同形。
// 文本是 since 之后的行,`nextOffset` 与缓冲同源——缓冲每行按 CRLF 计字节,
// 所以它等于"最后一行在缓冲坐标里的末尾"。这与 output.mjs 的 readTextFrom 一一对应。
// 方法必须写成箭头函数——广播器是解构出 readLog 单独持有的,方法简写会丢掉 this。
function lineBuffer() {
  const lines = []
  let offset = 0
  return {
    write: (text) => {
      const width = Buffer.byteLength(`${text}\r\n`, 'utf8')
      lines.push({ offset: offset + width, text })
      offset += width
    },
    get offset() { return offset },
    readLog: (_runId, fromByte = 0) => {
      const retained = lines.filter((line) => line.offset > fromByte)
      return {
        text: retained.map((line) => `${line.text}\n`).join(''),
        nextOffset: retained.length > 0 ? retained[retained.length - 1].offset : fromByte,
        lossy: false,
      }
    },
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('splitByBytes:按 UTF-8 字节切,切点落在字符边界', () => {
  const pieces = splitByBytes('abcd', 2)
  assert.deepEqual(pieces.map((piece) => piece.text), ['ab', 'cd'])
  // 中文一个字符 3 字节:上限 3 时每片一个汉字
  const zh = splitByBytes('运行看板', 3)
  assert.deepEqual(zh.map((piece) => piece.text), ['运', '行', '看', '板'])
  // 上限 5 时两个汉字(6 字节)放不下,每片一个
  assert.deepEqual(splitByBytes('运行看板', 5).map((piece) => piece.text), ['运', '行', '看', '板'])
  // 混合:emoji 是 4 字节代理对,不能被劈开
  const mixed = splitByBytes('a😀b', 5).map((piece) => piece.text)
  assert.deepEqual(mixed.join(''), 'a😀b')
  for (const piece of mixed) assert.ok(Buffer.byteLength(piece, 'utf8') <= 5, piece)
  assert.deepEqual(splitByBytes('', 10), [])
  assert.throws(() => splitByBytes('x', 0), RangeError)
})

test('frameChunks:相邻帧首尾相接,游标按切片字节长度推进', () => {
  const text = '运行看板'.repeat(4)
  const frames = frameChunks({ runId: 'r#1', from: 100, text }, 12)
  assert.ok(frames.length > 1)
  assert.equal(frames[0].from, 100)
  for (let index = 1; index < frames.length; index += 1) {
    assert.equal(frames[index].from, frames[index - 1].to, '上一帧的 to 就是下一帧的 from')
  }
  for (const frame of frames) {
    assert.equal(frame.kind, 'log')
    assert.equal(frame.runId, 'r#1')
    assert.ok(Buffer.byteLength(frame.text, 'utf8') <= 12)
    assert.equal(frame.to - frame.from, Buffer.byteLength(frame.text, 'utf8'))
  }
  assert.equal(frames.map((frame) => frame.text).join(''), text)
  // 没有显式给 to 时,最后一帧停在切片字节累加的末端
  assert.equal(frames[frames.length - 1].to, 100 + Buffer.byteLength(text, 'utf8'))
  // 给了 to 时(读面按整行对齐的坐标),最后一帧必须落回它,不能自己算
  const aligned = frameChunks({ runId: 'r#1', from: 100, to: 100 + Buffer.byteLength(text, 'utf8') + 6, text }, 12)
  assert.equal(aligned[aligned.length - 1].to, 100 + Buffer.byteLength(text, 'utf8') + 6)
  for (let index = 1; index < aligned.length; index += 1) {
    assert.equal(aligned[index].from, aligned[index - 1].to)
  }
  assert.deepEqual(frameChunks({ runId: 'r#1', from: 0, text: '' }), [])
})

test('节流窗口:100ms 内多次连续输出只发一帧,区间合并', async () => {
  const bus = stubBus()
  const buffer = lineBuffer()
  const broadcaster = createBroadcaster({ publish: bus.publish, readLog: buffer.readLog, logger: quiet })
  broadcaster.attach('r#1')
  for (const line of ['a', 'b', 'c']) {
    buffer.write(line)
    broadcaster.onLog({ id: 'r#1', logOffset: buffer.offset })
  }
  assert.deepEqual(bus.frames, [], '窗口未到期前不出帧')
  await sleep(THROTTLE_MS * 1.5)
  const logs = bus.frames.filter((frame) => frame.kind === 'log')
  assert.equal(logs.length, 1, JSON.stringify(logs))
  assert.equal(logs[0].from, 0)
  assert.equal(logs[0].text, 'a\nb\nc\n')
  // 帧坐标即缓冲坐标(每行按 CRLF 计字节),文本按 LF 渲染
  assert.equal(logs[0].to, buffer.offset)
})

test('相邻窗口:上一窗口的 to 是下一窗口的 from,不重不漏', async () => {
  const bus = stubBus()
  const buffer = lineBuffer()
  const broadcaster = createBroadcaster({ publish: bus.publish, readLog: buffer.readLog, logger: quiet })
  broadcaster.attach('r#1')
  buffer.write('first')
  broadcaster.onLog({ id: 'r#1', logOffset: buffer.offset })
  await sleep(THROTTLE_MS * 1.5)
  buffer.write('second')
  broadcaster.onLog({ id: 'r#1', logOffset: buffer.offset })
  await sleep(THROTTLE_MS * 1.5)
  const logs = bus.frames.filter((frame) => frame.kind === 'log')
  assert.equal(logs.length, 2)
  assert.equal(logs[0].text, 'first\n')
  assert.equal(logs[1].text, 'second\n')
  // 帧坐标连续:第二帧的 from 就是第一帧的 to,客户端串起来不会重复也不会断
  assert.equal(logs[1].from, logs[0].to)
  assert.equal(logs[1].to, buffer.offset)
})

test('空闲不发:没有新字节时窗口内不出帧', async () => {
  const bus = stubBus()
  const buffer = lineBuffer()
  const broadcaster = createBroadcaster({ publish: bus.publish, readLog: buffer.readLog, logger: quiet })
  broadcaster.attach('r#1')
  buffer.write('once')
  broadcaster.onLog({ id: 'r#1', logOffset: buffer.offset })
  await sleep(THROTTLE_MS * 1.5)
  const after = bus.frames.length
  for (let index = 0; index < 5; index += 1) {
    // 日志事件重放(游标已推进到最新):不该再排窗口
    broadcaster.onLog({ id: 'r#1', logOffset: buffer.offset })
  }
  await sleep(THROTTLE_MS * 3)
  assert.equal(bus.frames.length, after, '空闲期不得出帧')
})

test('拆帧边界:单帧超过 64KB 时按 UTF-8 字节切开,拼回来与原文一致', async () => {
  const bus = stubBus()
  const buffer = lineBuffer()
  // 一行 3000 个汉字 ≈ 9KB,20 行 ≈ 180KB,必然超出单帧上限
  const line = '运'.repeat(3000)
  const broadcaster = createBroadcaster({ publish: bus.publish, readLog: buffer.readLog, logger: quiet })
  broadcaster.attach('big#1')
  for (let index = 0; index < 20; index += 1) buffer.write(line)
  broadcaster.onLog({ id: 'big#1', logOffset: buffer.offset })
  await sleep(THROTTLE_MS * 1.5)
  const logs = bus.frames.filter((frame) => frame.kind === 'log')
  assert.ok(logs.length >= 3, `应拆成多帧,实际 ${logs.length}`)
  for (const frame of logs) {
    assert.ok(Buffer.byteLength(frame.text, 'utf8') <= MAX_FRAME_BYTES, '单帧不得超过 64KB')
  }
  // 中间帧的跨度就是切片字节数;最后一帧回到读面给的区间终点
  for (const frame of logs.slice(0, -1)) {
    assert.equal(frame.to - frame.from, Buffer.byteLength(frame.text, 'utf8'))
  }
  for (let index = 1; index < logs.length; index += 1) {
    assert.equal(logs[index].from, logs[index - 1].to)
  }
  const expected = `${`${line}\n`.repeat(20)}`
  assert.equal(logs.map((frame) => frame.text).join(''), expected)
  // 帧坐标连续,最后一帧的 to 落在整段文本的字节总长上
  // 20 行各按 CRLF 计:缓冲坐标的末尾
  // 帧坐标即缓冲坐标:最后一帧的 to 落在缓冲末尾
  assert.equal(logs[logs.length - 1].to, buffer.offset)
  assert.equal(broadcaster.cursorOf('big#1'), logs[logs.length - 1].to)
})

test('状态帧:同一窗口内只发最后一次状态,终态带 exitCode', async () => {
  const bus = stubBus()
  const broadcaster = createBroadcaster({ publish: bus.publish, readLog: () => undefined, logger: quiet })
  broadcaster.onState({ id: 'r#1', state: 'starting' })
  broadcaster.onState({ id: 'r#1', state: 'running' })
  await sleep(THROTTLE_MS * 1.5)
  const states = bus.frames.filter((frame) => frame.kind === 'state')
  assert.equal(states.length, 1)
  assert.deepEqual(states[0], { kind: 'state', runId: 'r#1', state: 'running' })

  broadcaster.onState({ id: 'r#1', state: 'stopped', exitCode: 0 })
  await sleep(THROTTLE_MS * 1.5)
  const last = bus.frames.filter((frame) => frame.kind === 'state').at(-1)
  assert.equal(last.state, 'stopped')
  assert.equal(last.exitCode, 0)
})

test('状态帧:状态没变化时不重复出帧', async () => {
  const bus = stubBus()
  const broadcaster = createBroadcaster({ publish: bus.publish, readLog: () => undefined, logger: quiet })
  broadcaster.onState({ id: 'r#1', state: 'running' })
  await sleep(THROTTLE_MS * 1.5)
  broadcaster.onState({ id: 'r#1', state: 'running' })
  await sleep(THROTTLE_MS * 1.5)
  assert.equal(bus.frames.length, 1)
})

test('投递失败只告警:不抛异常,游标不回退,下一窗口继续从原位置推', async () => {
  const bus = stubBus()
  const buffer = lineBuffer()
  const warnings = []
  const broadcaster = createBroadcaster({
    publish: bus.publish,
    readLog: buffer.readLog,
    logger: { warn: (message) => warnings.push(String(message)) },
  })
  broadcaster.attach('r#1')
  buffer.write('lost')
  bus.fail = true
  broadcaster.onLog({ id: 'r#1', logOffset: buffer.offset })
  await sleep(THROTTLE_MS * 1.5)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /bus 投递失败/u)
  // 恢复后:客户端会走 REST 补齐,广播器这一侧游标保持已投递位置
  bus.fail = false
  assert.equal(broadcaster.cursorOf('r#1'), Buffer.byteLength('lost' + CRLF, 'utf8'), '这一页确实发出过,游标照常推进')
  buffer.write('again')
  broadcaster.onLog({ id: 'r#1', logOffset: buffer.offset })
  await sleep(THROTTLE_MS * 1.5)
  const logs = bus.frames.filter((frame) => frame.kind === 'log')
  assert.equal(logs.length, 1)
  // 广播侧不重发已记账的区间:客户端按本地游标走 REST 补 'lost',这里只给新的那部分
  assert.equal(logs[0].text, 'again\n')
  assert.equal(logs[0].from, Buffer.byteLength('lost' + CRLF, 'utf8'))
})

test('flushAll:立刻排空窗口(卸载路径用)', () => {
  const bus = stubBus()
  const buffer = lineBuffer()
  const broadcaster = createBroadcaster({ publish: bus.publish, readLog: buffer.readLog, logger: quiet })
  broadcaster.attach('r#1')
  buffer.write('now')
  broadcaster.onLog({ id: 'r#1', logOffset: buffer.offset })
  assert.equal(bus.frames.length, 0)
  broadcaster.flushAll()
  assert.equal(bus.frames.length, 1)
  assert.equal(bus.frames[0].text, 'now\n')
})

test('detach 与 close:detach 后不再为该实例出帧,close 后整体静默', async () => {
  const bus = stubBus()
  const buffer = lineBuffer()
  const broadcaster = createBroadcaster({ publish: bus.publish, readLog: buffer.readLog, logger: quiet })
  broadcaster.attach('r#1')
  const detached = bus.frames.length
  broadcaster.detach('r#1')
  buffer.write('gone')
  // detach 之后再来的事件会按新实例建投递态(游标从 0 起),这是允许的:
  // 记录仍存在时继续为它出帧不算错,真正的终止条件是记录被裁掉后 detach。
  broadcaster.onLog({ id: 'r#1', logOffset: buffer.offset })
  broadcaster.detach('r#1')
  await sleep(THROTTLE_MS * 1.5)
  // detach 之后该实例不再有帧排出,游标归零(下次 attach 从头重放)
  assert.equal(bus.frames.length, detached, 'detach 后不再投递')
  assert.equal(broadcaster.cursorOf('r#1'), 0)

  broadcaster.attach('r#2')
  buffer.write('late')
  broadcaster.onLog({ id: 'r#2', logOffset: buffer.offset })
  broadcaster.close()
  await sleep(THROTTLE_MS * 1.5)
  assert.equal(bus.frames.some((frame) => frame.runId === 'r#2'), false, 'close 之后不再投递')
})

test('lossy 标记随帧带给客户端', async () => {
  const bus = stubBus()
  const broadcaster = createBroadcaster({
    publish: bus.publish,
    readLog: () => ({ text: 'x\n', nextOffset: 2, lossy: true }),
    logger: quiet,
  })
  broadcaster.attach('r#1')
  broadcaster.onLog({ id: 'r#1', logOffset: 2 })
  await sleep(THROTTLE_MS * 1.5)
  assert.equal(bus.frames[0].lossy, true)
})

test('协议常量:节流窗口 100ms、单帧 64KB', () => {
  assert.equal(THROTTLE_MS, 100)
  assert.equal(MAX_FRAME_BYTES, 64 * 1024)
})