import { createChangeNotifier } from '@mzzsfy/dsh-common-tools/host'
import { countedRun, countSnapshot, RUN_COUNTS_INTERVAL_MS } from '../shared/run-counts.js'

// 只在有人订阅看板时监听计数变化。周期校准与突发变化共用公共库的合并器。
export function publishRunCounts(bus, store) {
  let active
  const stop = () => {
    active?.dispose()
    active = null
  }
  const off = bus.onPresence(count => {
    if (!count) return stop()
    if (active) return active.refresh()
    const changes = createChangeNotifier(() => bus.publish(countSnapshot(store.runsState())))
    const offRecord = store.on('record', (before, after) => {
      if (!(before && countedRun(before)) && !countedRun(after)) return
      if (!before || before.runId !== after.runId || before.runSeq !== after.runSeq || before.state !== after.state
          || before.environmentPending !== after.environmentPending) changes.refresh()
    })
    const offRemoved = store.on('removed', (_id, _reason, record) => { if (countedRun(record)) changes.refresh() })
    const timer = setInterval(changes.refresh, RUN_COUNTS_INTERVAL_MS)
    timer.unref?.()
    active = {
      refresh: changes.refresh,
      dispose() { clearInterval(timer); offRecord(); offRemoved(); changes.dispose() },
    }
    changes.refresh()
  })
  return () => { off(); stop() }
}
