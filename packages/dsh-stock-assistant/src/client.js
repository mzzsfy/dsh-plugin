window.__ModuleLoader__.load({
  id: '@mzzsfy/dsh-stock-assistant',
  factory(require) {
    // 判定器与文案来自客户端模块, 装载器按调用约定把它们注入进来(与内置模块同一入口, 不额外占包导出)
    // ---- 异动判据(内联) ----
    // 宿主 client 装载器只认平台种子、已装载模块与已注册包工厂三种来源, 包内相对 .mjs 不在其中:
    // 拆成独立文件会让整个包以 "missed the module table" 装载失败, 判定器必须留在本 factory 内。
    // 异动判据: 先看"这一拍相对它自己的常态有多快", 再看"这段行情整体走得有多异常"。
    // 一拍的对数收益除以其常态尺度与时间的开方, 得到瞬时针速比; 整段累计收益除以同一尺度与段时长开方, 得到整段均速比。
    // 前者防单笔毛刺(一拍要够大), 后者防慢火(整段要够异常); 再看绝对幅度兜底, 三条同时成立才值得叫人。
    const MAD_TO_SIGMA = 1.4826
    const SAMPLE_FLOOR = 1e-5
    // 采样间隔未知时的兜底: 悬浮盯盘最短轮询间隔就是这一档, 只在第一拍归一时用
    const DEFAULT_SPACING = 10 * 1000

    const median = values => {
      const sorted = [...values].sort((a, b) => a - b)
      const middle = sorted.length >> 1
      return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
    }
    // 常态每拍成交量: 用每一拍的增量本身, 不用相邻样本相减。
    // 价格持平的拍不进样本(没有价差可判), 但它带来的成交量必须按拍计入, 否则样本间的差值会跨越多拍, 基线被放大整数倍。
    // 取中位数而不是均值, 免得异动段自己的大单把基线抬起来
    const medianBursts = bursts => {
      const known = bursts.filter(value => value !== null && value >= 0)
      return known.length ? median(known) : null
    }
    const madOf = values => {
      const middle = median(values)
      return median(values.map(value => Math.abs(value - middle)))
    }

    // 常态尺度: 中位数绝对偏差换成标准差; 样本少时它会被极端值压塌, 用均方根打底(取一半)
    const scaleOf = values => {
      if (values.length < 3) return NaN
      const rms = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / values.length)
      return Math.max(MAD_TO_SIGMA * madOf(values), rms * 0.5, SAMPLE_FLOOR)
    }

    const JUMP_DEFAULTS = {
      // 常态尺度看多少拍: 多看几眼才认得出"这一段比它自己平时异常", 太短会跟着行情自身一起变大
      scaleTicks: 24,
      // 瞬时针速比: 这一拍相对常态要快多少倍
      momentum: 1,
      // 整段均速比: 整段累计偏离相对"这么多时间本该有的抖动"要异常多少倍
      velocity: 2,
      // 触发幅度底线: 涨幅太小的抖动不值得叫人, 也挡住低波动品种在小数位上的来回
      trigger: 0.025,
      // 常态尺度下限: 一个最小变动价位的报价本身就带量化噪声, 不能让它把尺度压到近乎为零
      floorScale: 0.0005,
      // 同一段行情只算一次, 段内异动拍之间允许的最大空档
      segmentGap: 5 * 60 * 1000,
      // 涨幅回吐到触发幅度的一半, 这段行情就算走完了
      fadeRatio: 0.5,
      // 量能确认: 这一段的成交量相对自身常态要放大多少倍。价格跳变必须有人真的在买卖,
      // 只靠价格的异动常常是流动性瞬间缺失(空价)造成的假象, 这是价格判据自己看不出来的
      volumeRatio: 1.5,
      // 量能基线看多少拍: 与常态尺度同一批样本, 少于此数就不做量能确认
      volumeTicks: 24,
      // 确认时长: 越线后再撑这么久才叫人, 拉一下就走的不算
      holdTime: 15 * 1000,
      cooldown: 15 * 60 * 1000,
    }

    const stepMinutes = (at, previousAt, spacing) => Math.max(spacing, at - previousAt) / 60_000

    // ---- 灵敏度: 用户只调一个数, 它要同时管住"多大才算事"与"多久算急" ----
    // 刻度是 0.1…1, 步进 0.1, 默认 0.5。0.1 端最保守、1 端最灵敏, 单调且没有"调了等于没调"的死区。
    // 不设 0: 滑块拖到最左就归零看着像"关掉灵敏度", 实际判定器仍在工作, 0.1 起更贴合直觉
    const JUMP_SENSITIVITY = { min: 0.1, max: 1, step: 0.1, default: 0.5 }
    // 刻度换算: 浮点步进会留下 0.30000000000000004 这类尾巴, 先归到刻度再参与计算
    const TICKS_PER_UNIT = 1 / JUMP_SENSITIVITY.step
    const normalizeSensitivity = value => Math.min(JUMP_SENSITIVITY.max, Math.max(JUMP_SENSITIVITY.min, Math.round(Number(value) * TICKS_PER_UNIT) / TICKS_PER_UNIT))
    // 幅度底线随灵敏度指数变化: 刻度 1 降到五分之一, 0.1 抬到三倍。两端落在实测可用区间的边界上
    const TRIGGER_SPAN = Math.log(3), SENSITIVITY_MIDDLE = 0.5
    const sensitivityTrigger = level => JUMP_DEFAULTS.trigger * Math.exp((SENSITIVITY_MIDDLE - normalizeSensitivity(level)) * TRIGGER_SPAN)
    // 速度门槛与冷却按线性走: 迟钝一端多要三成异常度, 灵敏一端少要三成; 冷却从 0 到加倍
    const VELOCITY_SPAN = 1.2, COOLDOWN_SPAN = 15 * 60 * 1000
    const sensitivityConfig = (level = JUMP_SENSITIVITY.default) => {
      const scaled = normalizeSensitivity(level)
      const dull = SENSITIVITY_MIDDLE - scaled
      return {
        trigger: sensitivityTrigger(scaled),
        velocity: JUMP_DEFAULTS.velocity + dull * VELOCITY_SPAN,
        cooldown: JUMP_DEFAULTS.cooldown + dull * COOLDOWN_SPAN,
      }
    }

    const VERY_LATE_LIMIT = 10, SECONDS_PER_MINUTE = 60
    // 回放: 一条匀速斜坡(rate 每秒涨幅)在某一档灵敏度下多久叫出来, 不叫返回 null。
    // 斜坡上常态尺度恒为零, 因此它测的是"门槛多久被走到", 不含真实行情里噪声帮忙的成分
    const RAMP_MAX_MINUTES = 60
    const MILLIS_PER_SECOND = 1000
    const RAMP_STEP_MS = 10 * 1000
    const rampFireAt = (level, rate) => {
      const detector = createJumpDetector({ ...sensitivityConfig(level), spacing: RAMP_STEP_MS })
      for (let index = 0; index <= Math.round(RAMP_MAX_MINUTES * SECONDS_PER_MINUTE * MILLIS_PER_SECOND / RAMP_STEP_MS); index++) {
        if (detector.feed({ at: index * RAMP_STEP_MS, price: 10 * Math.exp(rate * index * RAMP_STEP_MS / MILLIS_PER_SECOND) })?.fire) return index * RAMP_STEP_MS / MILLIS_PER_SECOND
      }
      return null
    }
    const MINUTES_TEXT = ['零分钟', '一分钟', '两分钟', '三分钟', '四分钟', '五分钟', '六分钟', '七分钟', '八分钟', '九分钟']
    const minutesText = count => MINUTES_TEXT[count] ?? `${count} 分钟`
    const verdictText = seconds => seconds == null ? '不叫'
      : seconds <= SECONDS_PER_MINUTE ? '一分钟内就叫'
        : seconds <= VERY_LATE_LIMIT * SECONDS_PER_MINUTE ? `${minutesText(Math.floor(seconds / SECONDS_PER_MINUTE))}内叫`
          : '太慢'
    const TRAVEL_PCT = 0.05
    const RAMP_SPAN_SECONDS = 2 * 60
    // 达到触发点的用时: 幅度地板除以参考斜率。它回答"至少等多久", 与叫响时刻分开写
    const travelSeconds = level => Math.round(sensitivityTrigger(level) / (Math.log1p(TRAVEL_PCT) / RAMP_SPAN_SECONDS))
    // 文案说两件事: 这一档会拦住哪些行情、达到触发点后多久叫。
    // 用户关心的是延迟与漏报, 不是内部阈值; 两句话各按行显示, 不并成一条长串
    const SENSITIVITY_STEPS = Array.from({ length: Math.round((JUMP_SENSITIVITY.max - JUMP_SENSITIVITY.min) / JUMP_SENSITIVITY.step) + 1 }, (_, index) => normalizeSensitivity(JUMP_SENSITIVITY.min + index * JUMP_SENSITIVITY.step))
    function sensitivityLines(level = JUMP_SENSITIVITY.default) {
      const scaled = normalizeSensitivity(level)
      // 更迟钝一档的地板与本档的地板就是这一档的覆盖区间: 超过本档地板才叫, 越过迟钝档地板才算偏大
      const duller = SENSITIVITY_STEPS[SENSITIVITY_STEPS.indexOf(scaled) + 1]
      const threshold = sensitivityTrigger(scaled) * 100, ceiling = duller === undefined ? null : sensitivityTrigger(duller) * 100
      const fire = rampFireAt(scaled, Math.log1p(TRAVEL_PCT) / RAMP_SPAN_SECONDS)
      const reach = `涨跌 ${TRAVEL_PCT * 100}%（${threshold.toFixed(1)}% 以上就够）`
      const scope = ceiling == null ? `什么都叫（${threshold.toFixed(1)}% 以上就够）` : `偏大异动才叫（${ceiling.toFixed(1)}% 以上）`
      return [scope, `${reach}，${fire == null ? '叫不出来' : verdictText(fire)}`]
    }

    function createJumpDetector(options = {}) {
      const config = { ...JUMP_DEFAULTS, ...options }
      let spacing = config.spacing ?? DEFAULT_SPACING
      // 每拍增量流: 与样本分开维护, 价格持平的拍也计入, 这样"每拍成交量"的口径才一致
      const pushBurst = value => {
        bursts.push(value)
        if (bursts.length > config.volumeTicks * 2) bursts.shift()
      }
      let samples = [], bursts = [], segment = null, firedAt = -Infinity, cooldownUntil = -Infinity
      const clearSamples = () => { samples = []; bursts = []; segment = null }
      return {
        get segment() { return { ...segment } },
        get firedAt() { return firedAt },
        reset() { clearSamples(); firedAt = cooldownUntil = -Infinity },
        // 换档从新样本起算，不回放旧段，也不缩短已经开始的冷却。
        setSensitivity(level) {
          const next = sensitivityConfig(level)
          if (next.trigger === config.trigger) return
          Object.assign(config, next)
          clearSamples()
        },
        // 采样间隔变了,同样的拍距代表的时间跨度不同;重建样本口径,不重置冷却与已触发记录
        setSpacing(next) {
          if (next === spacing) return
          spacing = next
          clearSamples()
        },
        // 返回 fire 表示这次异动确认成立, 调用方负责去重与展示; 其余返回值只供测试观察
        feed({ at, price, volume }) {
          const previous = samples.at(-1)
          if (!Number.isSafeInteger(at) || !(price > 0) || (previous && at <= previous.at)) return null
          // 成交量可以是缺失的(finnhub 不给量): 缺量的行情不做量能确认, 只按价格判
          const lot = Number.isFinite(volume) && volume >= 0 ? volume : null
          // 价格没动的拍不参与价差判定, 但它带来的成交量必须留在累计量里:
          // 直接丢掉这一拍, 下次进样本时 volume 会一次跳过多拍的增量, 基线被放大成整数倍, 真实异动被误拦
          if (previous && previous.price === price) {
            if (lot !== null && previous.volume !== null) pushBurst(lot - previous.volume)
            previous.volume = lot
            return null
          }
          if (!previous) {
            samples.push({ at, price, ratio: 0, volume: lot })
            return null
          }
          const ratio = Math.log(price / previous.price)
          const minutes = stepMinutes(at, previous.at, spacing)
          const control = samples.slice(-config.scaleTicks).map(sample => Math.abs(sample.ratio))
          // 累计成交量取相邻两拍之差才是"这一拍成交了多少"; 相减为负说明跨了交易日或来源重置, 这一拍作废
          const burst = lot === null || previous.volume === null ? null : lot - previous.volume
          pushBurst(burst)
          samples.push({ at, price, ratio, volume: lot })
          if (samples.length > config.scaleTicks * 2) samples.shift()
          // 报价的量化误差会混进常态尺度, 一位小数的品种干脆踩到地板, 抬高门限让它主要靠幅度与念速判
          const scale = Math.max(scaleOf(control), config.floorScale)
          if (!Number.isFinite(scale)) return null
          const instant = Math.abs(ratio) / (scale * Math.sqrt(minutes))
          const dir = Math.sign(ratio)
          // 段: 同向异动拍连着来的那一串行情; 反向、空档过长或回吐过多都算这段走完
          if (segment) {
            const run = Math.log(segment.peakPrice / segment.fromPrice) * segment.dir
            const now = Math.log(price / segment.fromPrice) * segment.dir
            const faded = run - now >= config.trigger * config.fadeRatio
            if (segment.dir !== dir || at - segment.lastMove > config.segmentGap || faded) segment = null
          }
          if (instant > config.momentum) {
            // 基线必须取"段开始之前"的样本: 取最后若干拍会把刚起步的异动量也算进常态, 门槛被自己抬高
            if (!segment) segment = { dir, fromAt: at, fromPrice: price, peakPrice: price, lastMove: at, confirmFrom: null, ticks: 0, volume: 0, volumeBase: medianBursts(bursts.slice(-config.volumeTicks - 1, -1)) }
            segment.lastMove = at
            if (dir > 0 ? price > segment.peakPrice : price < segment.peakPrice) segment.peakPrice = price
          }
          if (!segment) return null
          // 段内累计成交量只数走出来的那几拍; 丢量的拍把整段降级为"无量", 不能拿一半的量去比常态
          segment.ticks += 1
          segment.volume = segment.volume === null || burst === null || burst < 0 ? null : segment.volume + burst
          const gain = Math.log(segment.peakPrice / segment.fromPrice)
          const travel = Math.abs(gain)
          // 幅度带方向: 涨为正、跌为负
          const growth = travel * segment.dir
          const minutesTotal = Math.max(spacing, at - segment.fromAt) / 60_000
          const velocity = travel / (scale * Math.sqrt(minutesTotal))
          // 量能比: 段内每拍平均成交量 / 常态每拍成交量。缺量(来源不给 volume 或样本不足)时不拦
          const volumeRatio = segment.volume !== null && segment.volumeBase !== null && segment.volumeBase > 0 ? segment.volume / segment.ticks / segment.volumeBase : null
          const volumeOk = volumeRatio === null || volumeRatio >= config.volumeRatio
          const qualified = instant > config.momentum && travel > config.trigger && velocity > config.velocity && volumeOk
          segment.confirmFrom = qualified ? segment.confirmFrom ?? at : null
          const settled = segment.confirmFrom != null && at - segment.confirmFrom >= config.holdTime && at >= cooldownUntil
          const verdict = { dir, growth, fire: false, instant, velocity, volumeRatio }
          if (!settled) return verdict
          firedAt = at
          cooldownUntil = at + config.cooldown
          // 叫完这段就作废: 同一波行情的后续拍不该再叫人, 冷却期也从下一次异动重新算
          const event = { dir: segment.dir, growth, fromPrice: segment.fromPrice, toPrice: segment.peakPrice, fromAt: segment.fromAt, toAt: at }
          segment = null
          return { ...verdict, fire: true, event }
        },
      }
    }

    // 文案: 名称 + 现价 + 这一段涨跌多少 + 起点价与时刻 + 区间长度
    // 价格与时刻的渲染由调用方注入: 悬浮窗与列表用的是同一份精度与时钟口径
    function jumpAlertText({ name, event, price, clock }) {
      const pct = `${event.dir > 0 ? '+' : ''}${(event.growth * 100).toFixed(2)}%`
      const seconds = Math.max(0, Math.round((event.toAt - event.fromAt) / 1000))
      const span = seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`
      const from = `${price(event.fromPrice)}${clock ? ` (${clock(event.fromAt)})` : ''}`
      return {
        kind: event.dir > 0 ? 'surge' : 'plunge',
        title: `${event.dir > 0 ? '暴涨' : '暴跌'}提醒 · ${name}`,
        body: `${price(event.toPrice)}，${pct}（${from} → ${price(event.toPrice)}，${span}）`,
      }
    }

    const PANEL_ID = 'stock-assistant', BASE = '/api/stock-assistant', BROWSE_PAGE = 50, BROWSE_SYNC_POLL_MS = 5 * 1000
    // 缺时区元数据时的兜底: 沿用沪深口径, 虚拟币市场都必须由 MARKET_META 带到客户端
    const DEFAULT_TIMEZONE = 'Asia/Shanghai'
    // 单票标签上限与服务端 schemas.MAX_TAGS 一致, 由 tags-schema 测试守卫; 客户端只做前置提示, 服务端仍校验
    const MAX_TAGS = 8
    // 与 schemas 的 fallbackInstanceIds 上限一致: 超出的备源保存时会被整份配置拒绝, 这里提前挡住
    const MAX_FALLBACKS = 3
    // 列基准精度与差值小数上限: 差值尾数超过十位没人读, 虚拟币最小 tick 到十二位也留得住有效数字
    const PRICE_COLUMN_SCALE = 2, CHANGE_SCALE = 10
    // 浮点数能保住的十进制有效位数与倍率安全范围(JS 的 Number 到 1e308 溢出)
    const AUTO_SCALE_DIGITS = 16, RATIO_SHIFT_LIMIT = 300
    // 小数点后允许原样写出的连续零个数; 缩写下标按位生成, 不设上限
    const MAX_PLAIN_ZEROS = 4
    const SUB_DIGITS = '₀₁₂₃₄₅₆₇₈₉'
    const subscriptOf = count => [...String(count)].map(digit => SUB_DIGITS[Number(digit)]).join('')
    // K线结果的归属键: 拉取、校验、灌图三处必须用同一个拼法, 否则校验形同虚设
    function klineKeyOf(securityId, period) { return `${securityId}|${period}` }
    // 分时换代后等多久重取: 短于常规轮询, 让校准失败不是一整分钟的空白
    const TREND_RETRY_MS = 5 * 1000
    const KLINE_HISTORY_LIMIT = 1000, KLINE_INITIAL_BARS = 120, TREND_LIMIT = 250
    // 灌图计划: 空壳只清屏且不记 key(空数据上 fitContent 是 no-op, 记了就再也不会铺满);
    // 首次看到某个 key 才重置视口, 同一 key 下刷新保留用户缩放
    function klineShipPlan(shippedKey, key, hasData) {
      if (!hasData) return { fit: false, next: shippedKey }
      return { fit: shippedKey !== key, next: key }
    }
    // 首屏只铺最近一段, 更早的历史靠向右拖出来; 分时不限, 全天一根不少
    function klineViewportOf({ total, period, bars = KLINE_INITIAL_BARS }) {
      return period === 'trend' || total <= bars ? null : { from: total - bars, to: total - 1 }
    }
    function applyKlineViewport(scale, { total, period }) {
      const view = klineViewportOf({ total, period })
      if (view) scale.setVisibleLogicalRange(view)
      else scale.fitContent()
      return view
    }
    // 右边界由最新一根封住: 否则拖动能滚进一片没有数据的未来; 最新一根贴边, 不留空白右距。
    // 默认 0.2/0.1 的上下留白在 25 倍涨幅这种票上等于把下半屏让给空白, 收窄到 0.08/0.03,
    // 既不让最新一根贴死底边, 也不再让价格轴凭空落到 0 附近
    function chartOptions(theme, LWC = window.LightweightCharts) {
      return { crosshair: { mode: LWC.CrosshairMode.Normal }, timeScale: { timeVisible: false, borderColor: theme.gridLine, rightOffset: 0, fixRightEdge: true }, rightPriceScale: { borderColor: theme.gridLine, scaleMargins: { top: 0.08, bottom: 0.03 } }, layout: { background: { color: theme.background }, textColor: theme.textColor, panes: { separatorColor: theme.separator || theme.gridLine, enableResize: false } }, grid: { vertLines: { color: theme.gridLine }, horzLines: { color: theme.gridLine } }, autoSize: true }
    }
    // 分组 tab 的保留键: 标签名来自用户输入且只校验长度, 用不可见前缀保证不会与真实标签撞键
    const ALL_TAB_KEY = '\u0000all', REST_TAB_KEY = '\u0000rest', TAG_PREFIX = 'tag:', WATCHLIST_PANEL_ID = 'ssb-watchlist-panel'
    // 自选的分组切面: 全部 → 各标签(按首次出现顺序) → 未分组(仅当有无标签票)。
    // 一只票可有多个标签, 因此会同时出现在多个 tab 里; 列表与详情编辑共用这一份归属答案
    function tagTabs(order, items) {
      // 只认确实存在的标的: 自选与明细表短暂不一致时, 不存在的 id 既不该进 tab 也不该进未分组
      const known = order.filter(id => items[id])
      const tagsOf = id => items[id].tags || []
      const names = [...new Set(known.flatMap(tagsOf))]
      const tabs = [
        { key: ALL_TAB_KEY, label: '全部', ids: known },
        ...names.map(name => ({ key: `${TAG_PREFIX}${name}`, label: name, ids: known.filter(id => tagsOf(id).includes(name)) })),
      ]
      const rest = known.filter(id => !tagsOf(id).length)
      if (rest.length) tabs.push({ key: REST_TAB_KEY, label: '未分组', ids: rest })
      return tabs
    }
    // 激活键可能已失效(标签被解散或改名): 回退首个 tab, 而不是渲染空白列表
    const resolveTab = (tabs, key) => tabs.find(tab => tab.key === key) || tabs[0]
    // 刷新失败仍保留上次价格，按最近一次尝试选择整条记录，不能把旧价和成功状态拼起来。
    const attemptAt = entry => entry.lastAttemptAt ?? entry.quote?.receivedAt ?? 0
    function latestQuoteEntry(own, panel, id) {
      const local = own?.quotes?.[id], shared = panel?.quotes?.[id]
      if (!local) return shared
      if (!shared) return local
      const delta = attemptAt(local) - attemptAt(shared)
      if (delta) return delta > 0 ? local : shared
      const sequence = own.snapshotSeq - panel.snapshotSeq
      if (sequence) return sequence > 0 ? local : shared
      return shared.health !== 'ok' ? shared : local
    }
    // 分时蜡烛的时间是 HH:MM 标签, 日期解析器认不出来
    const CLOCK = /^\d{1,2}:\d{2}(:\d{2})?$/
    // 来源偶发给 null 字段: LWC 只跳过 undefined, null 会按 0 参与价格轴范围把整图压扁;
    // 而非有限的 OHLC 又不能留成 NaN —— 它会顺着均线的滑动窗口把后面所有指标值一起毒掉。
    // 所以四个价格有任一缺失就丢掉整根, 其余字段(avg/amount 等)原样带过去: 分时均价线靠 avg
    function sanitizeCandles(list) {
      return (list || []).flatMap(candle => {
        const prices = { open: finiteOr(candle.open), high: finiteOr(candle.high), low: finiteOr(candle.low), close: finiteOr(candle.close) }
        if (!Object.values(prices).every(Number.isFinite)) return []
        // 时间戳坏掉整根丢弃: 图表库遇到非法日期字符串会抛, 而异常发生在 effect 里,
        // 会把整块图表连同面板一起卸掉, 代价远大于少一根蜡烛.
        // 注意不能用 Number() 来判断——Number('') / Number(true) / Number([]) 全是有限值
        const at = candle.at, time = candle.time
        if (at != null && !(typeof at === 'number' ? Number.isFinite(at) : typeof at === 'string' && !Number.isNaN(Date.parse(at)))) return []
        if (time != null && !(typeof time === 'number' ? Number.isFinite(time) : typeof time === 'string' && (CLOCK.test(time) || !Number.isNaN(Date.parse(time))))) return []
        const volume = finiteOr(candle.volume), avg = finiteOr(candle.avg)
        // 缺失一律给 undefined 而不是 NaN, 让下游的 ?? / 默认值能正常接住
        return [{ ...candle, ...prices, volume: Number.isFinite(volume) ? volume : undefined, avg: Number.isFinite(avg) ? avg : undefined }]
      })
    }
    // 缺失值不是 0: 直接 Number() 会把 null 变成真实的 0, 画到图上就是一条压在地板上的线
    const finiteOr = value => value == null || value === '' ? NaN : Number(value)
    // 多笔成本取最低价作为成本基准: 汇总盈亏按它算, 其余成本只作参考线(各自仍显示与现价的百分比)
    const costBaseOf = marks => { const prices = (marks || []).filter(mark => mark.kind === 'cost').map(mark => mark.price); return prices.length ? Math.min(...prices) : null }
    // 持仓盈亏口径唯一实现: 自选列表、详情与悬浮盯盘共用, 只在显示处各自定精度。
    // 没有现价时仍返回基准, 让调用方能显示"有成本但暂缺行情"的占位
    const costPlOf = (marks, last) => {
      const base = costBaseOf(marks)
      if (base == null) return null
      const price = finiteOr(last)
      return Number.isFinite(price) ? { base, amount: price - base, pct: (price - base) / base * 100 } : { base, amount: null, pct: null }
    }
    // 自选条目 + 报价 → 聚合行: 币种与成本基准的取法与详情页完全一致, 否则列表头与详情会各说各话
    const positionRowsOf = (w, quotes) => (w?.order || []).map(id => {
      const item = w.items?.[id]
      if (!item) return null
      const last = quotes?.[id]?.quote?.last
      return { id, currency: item.currency || '', quantity: item.quantity, marks: item.marks, last: last ?? null }
    }).filter(Boolean)
    // 报价可能以定点字符串给出(来源原样转发), 与宿主 position.mjs 的 numeric 同一条规则
    const numeric = value => {
      if (typeof value === 'number') return Number.isFinite(value) ? value : null
      if (typeof value !== 'string' || !value.trim()) return null
      const parsed = Number(value)
      return Number.isFinite(parsed) ? parsed : null
    }
    // 账户层汇总: 按数量加权, 跨币种不合并(汇率是另一个数据面), 缺价与没录数量分开计数。
    // 与宿主 position.mjs 同一口径 —— client 不能引用 host 代码, 所以在这里独立实现,
    // 并由 test/position-parity.test.mjs 用同一批行对拍, 防止两份实现悄悄漂移
    function summarizePositionsClient(rows) {
      const groups = new Map()
      for (const row of rows || []) {
        const currency = row?.currency
        if (typeof currency !== 'string' || !currency) continue
        // 没录数量的自选不构成持仓, 但要计数, 界面才能说清"还有几只没算进来"
        const hasQuantity = Number.isFinite(row.quantity) && row.quantity > 0
        const group = groups.get(currency) || { cost: 0, marketValue: 0, counted: 0, missingPrice: 0, noQuantity: 0, missingIds: [] }
        groups.set(currency, group)
        if (!hasQuantity) { group.noQuantity += 1; continue }
        const base = numeric(row.cost) ?? costBaseOf(row.marks)
        const price = numeric(row.last)
        if (base === null || price === null) { group.missingPrice += 1; group.missingIds.push(row.id ?? null); continue }
        group.cost += base * row.quantity
        group.marketValue += price * row.quantity
        group.counted += 1
      }
      const byCurrency = {}
      for (const [currency, group] of groups) {
        const cost = toCents(group.cost), marketValue = toCents(group.marketValue), profit = toCents(marketValue - cost)
        byCurrency[currency] = { cost, marketValue, profit, profitPct: cost === 0 ? null : profit / cost, counted: group.counted, missingPrice: group.missingPrice, noQuantity: group.noQuantity, missingIds: group.missingIds }
      }
      return { byCurrency }
    }
    // 金额按分位收口: 三位小数成本乘数量后累积成 1e-13 量级, 相加会让总计与明细对不上
    const toCents = value => Math.round(value * 100) / 100
    // 缺现价时不给 0: 占位符而不是「+0.00%」, 否则停牌会被读成持平
    const plTextOf = pl => pl?.pct == null ? '—' : `${signed(pl.pct.toFixed(2))}%`
    const plAmountOf = (pl, scale) => pl?.amount == null ? '—' : signed(changeTextOf(pl.amount, scale))
    // 去掉小数部分多余的尾零, 整数位不动: "537.740000000" 读作 "537.74", "537.000" 读作 "537"
    function trimZeros(text) {
      if (!text.includes('.')) return text
      return text.replace(/\.?0+$/, '')
    }
    // 有效位取该数自身写出需要的位数: tick 精度往往比真实价粗(万亿供应量代币一枚只值 1e-12), 按 tick 截断会把价格写成 0。
    // 科学计数法 1.3213e-12 要连指数一起折算; 浮点尾噪(1.3644444444444444e-8)按十六位有效数字截断
    function autoScaleOf(value) {
      const [mantissa, exponent] = String(Number(value)).split('e')
      const digits = Math.max(0, (mantissa.split('.')[1] || '').length - (Number(exponent) || 0))
      return Math.min(digits, AUTO_SCALE_DIGITS)
    }
    // 价格标记按该证券的价位精度显示: 港股四位小数, 用 toString 会丢位数; 精度不够丢掉有效位时按该数自身的小数位走
    function priceTextOf(value, scale) {
      if (value == null || value === '' || Number.isNaN(Number(value))) return '—'
      return Number(value).toFixed(Math.max(scale ?? 2, autoScaleOf(value)))
    }
    // 连续零超过阈值才缩写: 0.000001234 在币圈读作 0.0₅1234, 逐位数列宽不会随 tick 精度膨胀。
    // 阈值与缩写必须用同一个数, 否则 0.00001234 写成 0.0₄1234 反而比原样更长
    function compactTextOf(text) {
      const match = /^0\.(0*)([1-9]\d*)$/.exec(text)
      return match && match[1].length > MAX_PLAIN_ZEROS ? `0.0${subscriptOf(match[1].length)}${match[2]}` : text
    }
    // 涨跌额记的是「差多少」, 补齐小数位只会读出一串无意义的尾零: 保留精度上限, 多余尾零去掉, 连续零按币圈写法缩写
    const changeTextOf = (value, scale) => value == null || value === '' || Number.isNaN(Number(value)) ? '—' : compactTextOf(trimZeros(Number(value).toFixed(Math.max(CHANGE_SCALE, scale ?? autoScaleOf(value)))))
    // 同一列里精度可能不同(币安 BTC 两位与 ETH 四位共用一行): 统一补到列基准, 逐列仍然对齐
    const priceColumnTextOf = (value, scale) => compactTextOf(priceTextOf(value, Math.max(scale ?? 2, PRICE_COLUMN_SCALE)))
    // 涨跌幅按比值算, 不拿定点字符串相除: 极端小价的两点定点后都是同一个最小单位, 直接相减会把 0.33% 读成 0.00%。
    // 先把两点统一到同一量级(10 的 `shift` 次方)再相除, 量级差多少位都不影响比值
    function ratioPctOf(last, base) {
      const a = Number(last), b = Number(base)
      if (!Number.isFinite(a) || !Number.isFinite(b) || !(b > 0)) return null
      // 量级差按点位取: 基准比现价小就放大现价, 反之缩小, 方向上要一致
      const shift = Math.round(Math.log10(b) - Math.log10(a))
      const lifted = a * 10 ** shift
      return Math.abs(shift) <= RATIO_SHIFT_LIMIT && Number.isFinite(lifted) && lifted > 0 ? (lifted - b) / b * 100 : (a - b) / b * 100
    }
    // 涨跌方向只在这里判一次: 面板与悬浮窗共用, 避免 0 被显示成涨或被当成跌
    const toneClass = pct => {
      const num = finiteOr(pct)
      return Number.isFinite(num) ? num > 0 ? ' ssb-up' : num < 0 ? ' ssb-down' : '' : ''
    }
    // 每个标记各自的盈亏口径: 成本看「现价相对它」的浮盈, 卖价看「它相对成本」的潜在收益,
    // 还没有成本时卖价退回相对现价——三个口径都是同一个式子, 只是基准不同
    const markPct = (mark, last, costBase) => {
      const base = mark.kind === 'cost' ? mark.price : costBase ?? last
      return base == null || last == null ? null : (mark.kind === 'cost' ? last - base : mark.price - base) / base * 100
    }
    // 成交额按万/亿缩写避免长列; zeroIsMissing 关掉时 0 按真值显示(成交量用)
    function formatAmount(value, { zeroIsMissing = true } = {}) {
      if (value == null) return '—'
      const amount = Number(value)
      if (!Number.isFinite(amount) || (zeroIsMissing && amount === 0)) return '—'
      if (Math.abs(amount) >= 1e8) return `${(amount / 1e8).toFixed(1)}亿`
      if (Math.abs(amount) >= 1e4) return `${(amount / 1e4).toFixed(0)}万`
      return amount.toFixed(0)
    }
    // 基础币数量常小于 1(0.4 枚), 按股口径取整会显示成 0: 不足一个币时保留有效位, 不丢成 0
    function baseVolumeText(value) {
      if (value == null) return '—'
      const amount = Number(value)
      if (!Number.isFinite(amount)) return '—'
      return Math.abs(amount) >= 1 ? formatAmount(amount, { zeroIsMissing: false }) : String(Number(amount.toPrecision(4)))
    }
    // 量比是纯倍率(来源已给 0.86 这种值), 换手率是百分数原值(0.12 表示 0.12%)
    const ratioText = value => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value).toFixed(2)
    const percentText = value => ratioText(value) == null ? null : `${ratioText(value)}%`
    // 一键全能力自举: 启用实例的适配器能力声明(capabilities×markets)是唯一事实源, 缺什么补什么
    const CAP_ORDER = ['quotes', 'kline', 'trend', 'catalog', 'search', 'calendar']
    // 能力级市场: 一个源可能只有部分能力跨市场(新浪只对沪深给目录), 缺声明时按全市场算
    const capabilityMarketsOf = (descriptor, capability) => descriptor?.capabilityMarkets?.[capability] ?? descriptor?.markets ?? []
    const supportsTargetOf = (descriptor, capability, market) => !!descriptor?.capabilities.includes(capability) && capabilityMarketsOf(descriptor, capability).includes(market)
    const instrumentOf = (market, markets) => markets?.[market]?.instrument || 'equity'
    const bootstrapRoutes = ({ adapters, providers, routes, markets: marketMeta = null }) => {
      const enabled = providers.filter(p => p.enabled)
      if (!enabled.length) return routes
      const out = [...routes]
      const capabilities = [...new Set(enabled.flatMap(p => adapters.find(a => a.adapterId === p.adapterId)?.capabilities || []))]
      const markets = [...new Set(enabled.flatMap(p => adapters.find(a => a.adapterId === p.adapterId)?.markets || []))]
      for (const market of markets) for (const capability of CAP_ORDER.filter(c => capabilities.includes(c))) {
        if (capability === 'calendar' && !['XSHG', 'XSHE'].includes(market)) continue
        if (out.some(r => r.market === market && r.capability === capability)) continue
        const supporters = enabled.filter(p => { const d = adapters.find(a => a.adapterId === p.adapterId); return supportsTargetOf(d, capability, market) }).sort((a, b) => (adapters.find(x => x.adapterId === a.adapterId)?.capabilities || []).length - (adapters.find(x => x.adapterId === b.adapterId)?.capabilities || []).length)
        if (!supporters.length) continue
        const marketRoute = out.find(r => r.market === market)
        const minCaps = (adapters.find(x => x.adapterId === supporters[0].adapterId)?.capabilities || []).length
        const preferred = supporters.find(p => p.id === marketRoute?.primaryInstanceId && (adapters.find(x => x.adapterId === p.adapterId)?.capabilities || []).length === minCaps)
        const primary = preferred || supporters[0]
        // 只有报价/K线/分时支持备用源(schema 约束), 其余能力恒单源不切换
        const failover = ['quotes', 'kline', 'trend'].includes(capability)
        // 一键自举只配一个备用源: 多级降级交给用户自己在设置页加, 不替人猜优先级
        const fallbacks = failover ? supporters.filter(p => p.id !== primary.id).map(p => p.id).slice(0, 1) : []
        out.push({ id: `${market.toLowerCase()}-${capability}`, capability, market, instrument: instrumentOf(market, marketMeta), primaryInstanceId: primary.id, fallbackInstanceIds: fallbacks, failoverMode: failover && fallbacks.length ? 'network' : 'off', maxDelaySeconds: null, acceptUnknownDelay: true })
      }
      return out
    }
    // 探针失败按目标粒度剔除: 主源不可用提升首个可用备源, 备源不可用仅移除该备源。
    // 全部目标都探不通时原样保留: 探针失败可能只是当次网络抖动或出口被拒(整站拒绝时每个市场都会失败),
    // 删掉配置等于替用户永久放弃这个市场, 运行时还会因此报 NO_ROUTE 且无处重试。
    const pruneDeniedTargets = (routes, deniedKeys) => routes.map(route => {
      const target = id => `${id}:${route.capability}:${route.market}`
      const alive = [route.primaryInstanceId, ...route.fallbackInstanceIds].filter(id => !deniedKeys.has(target(id)))
      if (!alive.length) return route
      return { ...route, primaryInstanceId: alive[0], fallbackInstanceIds: alive.slice(1), failoverMode: alive.length > 1 ? route.failoverMode : 'off' }
    })
    // 检查按能力逐批: 一次只探一个能力, 进度可读, 每批目标数也留在单次请求预算之内。
    // 覆盖 schemas.CAPABILITIES 全集; 分时是独立能力, 不能因为"单源剪不掉"就跳过体检
    const CHECK_CAPABILITIES = ['quotes', 'kline', 'trend', 'catalog', 'search', 'calendar', 'info', 'flow']
    // 进度与提示里的能力短名; 市场页的格子另有一套更长的「证券目录/远程搜索」标签
    const CAPABILITY_LABELS = { quotes: '行情', kline: 'K线', trend: '分时', catalog: '目录', search: '搜索', calendar: '日历', info: '快讯', flow: '板块' }
    // 检查结果按能力分组保留失败明细: 只报"8 项失败"无法定位是哪个市场、哪个来源、什么错误
    const summarizeRecommendedCheck = (checks, at) => ({
      at, total: checks.length, ready: checks.filter(check => check.status === 'ready').length,
      groups: CHECK_CAPABILITIES.flatMap(capability => {
        const list = checks.filter(check => check.capability === capability)
        if (!list.length) return []
        const count = status => list.filter(check => check.status === status).length
        return [{ capability, total: list.length, ready: count('ready'), denied: count('denied'),
          failures: list.filter(check => check.status !== 'ready').map(check => ({ market: check.market, providerInstanceId: check.providerInstanceId, status: check.status, error: check.error || null })) }]
      }),
    })
    // 市场名与短名: 身份行用短名, 设置页与下拉用全名; 缺市场时回落到宿主下发的 market 代码
    const BROWSE_MARKETS = { XSHG: '沪 A', XSHE: '深 A', XHKG: '港股', XNAS: '纳斯达克', XNYS: '纽交所', XJPX: '日本', XKRX: '韩国', XLON: '英国', BINANCE: '币安', LBANK: 'LBank', OTHER: '其他' }
    const MARKET_LABEL = { XSHG: '沪', XSHE: '深', XHKG: '港', XNAS: '美', XNYS: '美', XJPX: '日', XKRX: '韩', XLON: '英', BINANCE: '币', LBANK: 'LB', OTHER: '其他' }
    // 品种只用于显示: 身份由交易所与代码确定, 同市场的股票与场内基金共用代码空间, 与宿主 species 同一套代码空间规则
    // 只标场内基金——虚拟币市场的短名本身已是「币」, 再标一次是重复; 港/日/韩/英无稳定代码空间时一律不猜
    const SPECIES_RULES = { XSHG: ['51', '52', '56', '58'], XSHE: ['15', '16', '18'], XNAS: ['SPY', 'QQQ', 'IWM', 'DIA'], XNYS: ['SPY'] }
    const speciesBadgeOf = item => { const prefixes = SPECIES_RULES[item.exchange], code = String(item.code || '').toUpperCase(); return prefixes && prefixes.some(prefix => code.startsWith(prefix)) ? 'ETF' : null }
    // 客户端请求的三种时限: 普通读写、探针、目录同步; 超时统一折算成用户可读且可退避的中文错误
    const REQUEST_TIMEOUT_MESSAGE = '请求超时，请重试'
    // 页面重置/换代主动中止在飞请求不是故障: 用可识别的取消错误代替英文 AbortError
    const REQUEST_CANCELLED_MESSAGE = '请求已取消，请重试'
    const ROUTE_TIMEOUT_FALLBACK_MS = 10 * 1000, ROUTE_TIMEOUT_SLACK_MS = 1 * 1000
    const PROVIDER_CHECK_TIMEOUT_MS = 120 * 1000 + ROUTE_TIMEOUT_SLACK_MS
    // 与宿主选路一致: 市场决定证券类型, 图表按 (市场, 证券类型) 取代次
    function chartRouteEpoch(data, securityId, capability) {
      const [market, instrument] = String(securityId || '').split(':')
      // 默认路由只按能力与市场分派,没有 instrument;只有显式配置了品种的路由才要求品种一致
      const route = data?.control?.routes?.find(r => r.capability === capability && r.market === market && (r.instrument === undefined || r.instrument === (instrument || 'equity')))
      return route && (data.routeSelections?.[route.id]?.routeEpoch ?? 0)
    }
    const dailyChartContext = (data, securityId) => JSON.stringify([data?.serverEpoch, data?.routingRevision, chartRouteEpoch(data, securityId, 'kline')])
    const DRAFT_CONFLICT_MESSAGE = '数据已被其他页面修改，或服务已重启。草稿已保留，请核对后放弃草稿，再基于最新配置编辑。'
    const draftConflict = (draft, data) => !!draft && (draft.conflict ||
      (draft.epoch != null && draft.epoch !== data?.serverEpoch) ||
      (Number.isInteger(draft.expectedRevision) && draft.expectedRevision !== data?.control?.revision))
    const configurationDraft = data => ({ providers: data.control.providers, routes: data.control.routes, expectedRevision: data.control.revision, epoch: data.serverEpoch, checkResults: [], probes: {}, dirty: false })
    function draftForView(draft, data) {
      if (!draft) return configurationDraft(data)
      return draft.dirty === false && !draft.conflict && draftConflict(draft, data) ? { ...draft, ...configurationDraft(data) } : draft
    }
    // 详情浮层族: 详情抽屉与叠在其上的确认层都算「详情仍开着」, 决定采集、peek 清理与关闭出口
    const isDetailOverlay = overlay => overlay === 'detail' || overlay === 'confirmRemove'
    function createPageRuntime({ layout, bus, tools, document: doc = document, fetch: request = fetch }) {
      let disposed = false, generation = 0, demandGeneration = 0, pageId = crypto.randomUUID(), timer, heartbeat, undoTimer, browseTimer, queryGeneration = 0, querying, composing = false
      const subscribers = new Set(), retiredEpochs = new Set(), requests = new Map()
      const chartFlights = new Map(), chartCooldowns = new Map(), trends = new Map()
      // 表格滚动位置只用于重挂载后恢复, 不进响应式 state: 滚动每帧写 state 会把整面板重渲染一遍
      let scrollTop = 0, peekFlight = null, browseFlight = null
      let state = { view: { view: 'list', query: '', selectedId: null, detailId: null, sort: 'manual', focusId: null, keyboardNavigating: false, frozenOrder: null, settingsDraft: null, recommendedCheck: null, alias: '', browseMarket: 'XSHG', browseRows: null, browseTotal: 0, browseOffset: 0, browseStale: false, browseProgress: null, notice: '', sourceNotice: {}, browsePeek: {} }, data: null, paused: false, error: '', errorCode: '', errorKey: '', dataError: '', busy: {}, candidates: [], composing: false, undo: null, peekQuotes: {} }
      function emit() { for (const fn of subscribers) fn() }
      function patch(next) { if (!disposed) { state = { ...state, ...next }; emit() } }
      // 操作错误按产生它的动作记账: 只有同名动作重试或用户关闭才清; 数据面快照刷新不清
      function clearOperationError(key) { if (state.errorKey === key) patch({ error: '', errorCode: '', errorKey: '' }) }
      function applySnapshot(data, explicit = false, fromPageRead = false) {
        if (disposed) return
        const watchlist = data?.control?.watchlist
        if (typeof data?.serverEpoch !== 'string' || !data.serverEpoch.trim() || !Number.isSafeInteger(data.snapshotSeq) || !Number.isSafeInteger(data.routingRevision) || !Number.isSafeInteger(data.control?.revision) || !Array.isArray(watchlist?.order) || !watchlist.items || typeof watchlist.items !== 'object' || Array.isArray(watchlist.items)) {
          patch({ dataError: '股票工具返回的快照不完整，请刷新重试' }); return
        }
        if (retiredEpochs.has(data.serverEpoch)) return
        const old = state.data
        if (old?.serverEpoch === data.serverEpoch && (old.snapshotSeq > data.snapshotSeq || old.control?.revision > data.control?.revision)) return
        if (old && old.serverEpoch !== data.serverEpoch) retiredEpochs.add(old.serverEpoch)
        const changedGeneration = old && (old.serverEpoch !== data.serverEpoch || old.routingRevision !== data.routingRevision)
        const reloadBrowse = (!old || changedGeneration) && browseVisible()
        reconcileChartReads(data, fromPageRead)
        if (changedGeneration) {
          peekFlight?.controller.abort(); peekFlight = null
          clearTimeout(browseTimer); browseFlight?.abort(); browseFlight = null
        }
        if (!explicit && state.paused && old && old.serverEpoch === data.serverEpoch && old.routingRevision === data.routingRevision && JSON.stringify(old.routeSelections) === JSON.stringify(data.routeSelections)) data = { ...data, quotes: old.quotes }
        patch({ data, dataError: '', ...(changedGeneration ? {
          peekQuotes: {}, busy: { ...state.busy, browse: false },
          view: { ...state.view, browseRows: null, browseOverview: null, browseSyncing: false, browseSyncError: null, browseStale: false, browseComplete: false, browseProgress: null, browseTotal: 0, browseOffset: 0 },
        } : {}) })
        if (reloadBrowse) { cancelBrowse(); runtime.loadBrowse(state.view.browseMarket, state.view.browseOffset).catch(() => {}) }
        return data
      }
      // 超时与外部取消都表现为 AbortError: 只有内部计时器触发的那次才折算成可重试的中文超时;
      // 其余 controller 被外部 abort(页面重置/换代)折算成带 cancelled 标记的取消错误, 由调用方决定静默还是提示
      async function api(path, method = 'GET', body, signal) {
        const cancelledError = () => Object.assign(new Error(REQUEST_CANCELLED_MESSAGE), { code: 'CANCELLED', cancelled: true })
        if (disposed || signal?.aborted) throw cancelledError()
        const controller = new AbortController()
        requests.set(controller, ['/watchlist', '/preferences', '/configuration', '/credential', '/operation'].includes(path.split('?')[0]))
        const abort = () => controller.abort(); signal?.addEventListener('abort', abort, { once: true })
        let timedOut = false
        // 普通路由的时限跟着服务端算出的预算走: 客户端先超时会把服务端还能等到的结果白白丢掉
        const routeBudget = state.data?.timeouts?.route
        const timeoutMs = path === '/provider-check' ? PROVIDER_CHECK_TIMEOUT_MS : (Number.isFinite(routeBudget) ? routeBudget : ROUTE_TIMEOUT_FALLBACK_MS) + ROUTE_TIMEOUT_SLACK_MS
        const timeoutError = () => Object.assign(new Error(REQUEST_TIMEOUT_MESSAGE), { code: 'TIMEOUT' })
        const invalidResponse = () => Object.assign(new Error('股票工具返回的数据不完整或格式有误，请重试'), { code: 'INVALID_RESPONSE' })
        const timeout = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
        try {
          let response
          try { response = await request(BASE + path, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: controller.signal }) }
          catch (error) {
            if (timedOut) throw timeoutError()
            if (controller.signal.aborted || error?.name === 'AbortError') throw cancelledError()
            throw Object.assign(new Error('连接股票工具失败，请重试'), { code: 'NETWORK', cause: error })
          }
          let result
          try { result = await response.json() } catch (error) {
            // 读响应体被中止(超时/页面重置)属于外部取消, 不能伪装成服务故障
            if (timedOut) throw timeoutError()
            if (controller.signal.aborted || error?.name === 'AbortError') throw cancelledError()
            // 插件 host 半区未激活时宿主对未注册路由回纯文本 "not found", 解析器报错对用户无信息量
            if (response.status === 401) throw Object.assign(new Error('登录状态已失效，请重新登录'), { code: 'AUTH_REQUIRED', status: 401 })
            if (response.status === 403) throw Object.assign(new Error('宿主拒绝了请求，请检查访问权限'), { code: 'FORBIDDEN', status: 403 })
            if (response.status === 404 && !response.headers?.get('content-type')?.includes('json')) throw Object.assign(new Error('股票工具服务不可用（HTTP 404）'), { code: 'SERVICE_UNAVAILABLE' })
            throw invalidResponse()
          }
          if (timedOut) throw timeoutError()
          if (controller.signal.aborted) throw cancelledError()
          if (typeof result?.ok !== 'boolean' || result.ok && !Object.hasOwn(result, 'data') || !result.ok && !result.error?.code) throw invalidResponse()
          if (!response.ok || !result.ok) { const e = new Error(result.error?.message || '请求失败'); Object.assign(e, result.error, { snapshot: result.snapshot, status: response.status }); throw e }
          return result.data
        } finally { clearTimeout(timeout); requests.delete(controller); signal?.removeEventListener('abort', abort) }
      }
      let snapshotFlight, queuedSnapshot, floatingOpen = false, hadConsumer = false, snapshotDirty = true
      const panelVisible = () => !disposed && doc.visibilityState !== 'hidden' && layout.panelInfo.getSnapshot().activePanelId === PANEL_ID
      const snapshotVisible = () => panelVisible() || !disposed && floatingOpen && doc.visibilityState !== 'hidden'
      function readQueuedSnapshot() {
        const batch = queuedSnapshot
        if (!batch || !snapshotVisible()) return
        queuedSnapshot = null
        const flight = snapshotFlight = { ...batch, controller: new AbortController(), gen: generation }
        snapshotDirty = false
        void receiveSnapshot(flight)
        return flight.promise
      }
      async function receiveSnapshot({ controller, gen, resolve }) {
        let accepted
        try {
          const data = await api('/snapshot', 'GET', undefined, controller.signal)
          if (!controller.signal.aborted && gen === generation) accepted = applySnapshot(data, false, true)
        } catch (error) {
          if (!disposed && gen === generation && !error.cancelled) patch({ dataError: error.message })
        } finally {
          if (snapshotFlight?.controller === controller) snapshotFlight = null
          resolve(accepted)
        }
      }
      const scheduler = tools.createSnapshotRefresh(readQueuedSnapshot)
      function loadPageSnapshot({ fresh = false } = {}) {
        if (!snapshotVisible()) { snapshotDirty = true; return Promise.resolve() }
        if (!fresh && snapshotFlight?.gen === generation) return snapshotFlight.promise
        if (!queuedSnapshot) {
          let resolve
          const promise = new Promise(done => { resolve = done })
          queuedSnapshot = { promise, resolve }
        }
        const { promise } = queuedSnapshot
        scheduler.refresh()
        return promise
      }
      // 已排队的重读只属于当前消费者。即使底层 fetch 忽略 abort，等待者也能立即退出。
      function cancelSnapshots() {
        snapshotDirty = true
        snapshotFlight?.controller.abort()
        snapshotFlight?.resolve()
        snapshotFlight = null
        queuedSnapshot?.resolve()
        queuedSnapshot = null
      }
      const invalidateSnapshot = () => loadPageSnapshot({ fresh: true })
      // 采集只跟随真正可见的内容: 详情抽屉(可能从浏览/搜索打开)要采集; 设置弹窗压住列表时停止;
      // 浏览/搜索主视图停止, 不能只看 view.view(list 在设置页仍不变)
      function wanted() {
        const view = state.view, watching = isDetailOverlay(view.overlay) || !view.overlay && (view.view === 'list' || view.view === 'detail')
        return !disposed && layout.panelInfo.getSnapshot().activePanelId === PANEL_ID && doc.visibilityState !== 'hidden' && !state.paused && watching
      }
      let lastWanted = null
      function sendDemand(force = false) {
        const active = wanted()
        if (active === lastWanted && !force) return
        lastWanted = active
        try { bus.publish({ type: 'watch-demand', pageId, generation: ++demandGeneration, active }) } catch {}
        clearInterval(heartbeat)
        if (active) { heartbeat = setInterval(() => sendDemand(true), 30 * 1000); heartbeat?.unref?.() }
      }
      const searchVisible = () => panelVisible() && state.view.view === 'search' && !state.view.overlay
      let resumeSearch = false
      function reconcileSearch() {
        if (searchVisible()) {
          if (resumeSearch) { resumeSearch = false; scheduleSearch(state.view.query) }
        } else if (querying) {
          clearTimeout(timer); querying.abort(); querying = null; queryGeneration++; resumeSearch = true
        }
      }
      const browseVisible = () => panelVisible() && state.view.view === 'browse' && !state.view.overlay
      let browsing = false
      function cancelBrowse() {
        clearTimeout(browseTimer); browseFlight?.abort(); browseFlight = null
        if (state.busy.browse) patch({ busy: { ...state.busy, browse: false } })
      }
      function reconcileBrowse() {
        const next = browseVisible()
        if (next === browsing) return
        browsing = next
        if (next) runtime.loadBrowse(state.view.browseMarket, state.view.browseOffset, true).catch(() => {})
        else cancelBrowse()
      }
      function visible() {
        sendDemand(); reconcileSearch(); reconcileBrowse()
        if (doc.visibilityState === 'hidden') cancelChartReads()
        const next = snapshotVisible(), resumed = next && !hadConsumer
        hadConsumer = next
        if (!next) { cancelSnapshots(); return }
        if (resumed || snapshotDirty) { invalidateSnapshot(); void reconcileWrites() }
      }
      function onReset() {
        generation++; queryGeneration++; querying?.abort()
        for (const [controller, keepOnReset] of requests) if (!keepOnReset) controller.abort()
        cancelSnapshots(); cancelBrowse(); cancelChartReads(); browsing = false
        patch({ kline: null, klineKey: null, klineContext: null, klineReset: generation })
        try { bus.publish({ type: 'watch-demand', pageId, generation: ++demandGeneration, active: false }) } catch {}
        pageId = crypto.randomUUID(); lastWanted = null
        visible()
      }
      // busy 按通道合并(自选/偏好共用一个写锁), 错误横幅按动作家族分账:
      // 偏好保存成功不能清掉自选失败的横幅, 反之亦然
      async function action(key, work, errorKey = key) {
        if (disposed || state.busy[key]) return
        // 同名动作重试即清掉它上次的错误; 别的动作(或数据面刷新)无权改写这条横幅
        clearOperationError(errorKey)
        patch({ busy: { ...state.busy, [key]: true } })
        try { return await work() }
        catch (e) {
          // 外部取消(页面重置/换代)是生命周期事件: 交给调用方收尾, 不写错误横幅
          if (e.cancelled) throw e
          if (e.snapshot) applySnapshot(e.snapshot)
          patch({ error: e.message, errorCode: e.code || '', errorKey })
          throw e
        }
        finally { patch({ busy: { ...state.busy, [key]: false } }) }
      }
      // 离开 detail 视图时统一清详情态, 防止列表视图残留 detail 面板
      // 换详情即清草稿: 收口在唯一的视图写入口, 浏览/搜索/悬浮窗/邻移都不必各自记得清,
      // 否则上一只输了一半的成本会被"保存成本"写到另一只身上。
      // 别名同理在这里回填: 新增一条打开路径时不必记得带 alias, 漏带的后果是把已存别名保存成空串。
      function updateView(next) {
        if (next.settingsDraft && state.data && next.settingsDraft.epoch == null) next = { ...next, settingsDraft: { ...next.settingsDraft, epoch: state.data.serverEpoch } }
        const leaveDetail = next.view && next.view !== 'detail' && !next.overlay
        const detailChanged = next.detailId !== undefined && next.detailId !== state.view.detailId
        const saved = next.detailId === undefined ? undefined : (state.data?.control?.watchlist?.items?.[next.detailId] || state.view.browsePeek?.[next.detailId])
        const alias = next.alias !== undefined ? { alias: next.alias } : detailChanged ? { alias: saved?.alias || '' } : {}
        // peek 报价只服务当前详情: 换标的/关抽屉/切视图时立刻释放, 不在页面内存里留旧标的行情
        const closesPeek = leaveDetail || detailChanged || (next.detailId === null) || (next.overlay !== undefined && !isDetailOverlay(next.overlay))
        if (closesPeek) { peekFlight?.controller.abort(); peekFlight = null; clearOperationError('peek') }
        patch({ view: { ...state.view, ...next, ...alias, ...(leaveDetail ? { detailId: null, alias: '', browsePeek: {} } : {}), ...(detailChanged ? { markDraft: null, tagDraft: null, markError: null, tagError: null } : {}) }, ...(closesPeek ? { peekQuotes: {} } : {}) })
        sendDemand(); reconcileSearch(); reconcileBrowse()
      }
      function scheduleSearch(query) {
        resumeSearch = false
        clearTimeout(timer); querying?.abort(); querying = null
        if (query !== state.view.query) patch({ candidates: [] })
        updateView({ query, selectedId: null }); clearOperationError('search')
        if (!searchVisible() || composing || !query.trim()) { patch({ candidates: [] }); return }
        querying = new AbortController()
        const gen = ++queryGeneration, routingRevision = state.data?.routingRevision, signal = querying.signal
        timer = setTimeout(async () => {
          try {
            for (const phase of ['local', 'remote']) {
              const result = await api(`/search?${new URLSearchParams({ q: query, phase })}`, 'GET', undefined, signal)
              if (disposed || signal.aborted || gen !== queryGeneration || state.data?.routingRevision !== routingRevision || result.routingRevision !== routingRevision) return
              const map = new Map((phase === 'remote' ? state.candidates : []).map(s => [s.id, s]))
              for (const item of result.items) map.set(item.id, item)
              patch({ candidates: [...map.values()] })
            }
          } catch (e) { if (!signal.aborted && gen === queryGeneration) patch({ error: e.message, errorCode: e.code || '', errorKey: 'search' }) }
          finally { if (querying?.signal === signal) querying = null }
        }, 300)
      }
      // 同一页签跨刷新只保留操作身份；恢复路径没有请求体，因此不可能重放写入。
      const writeLabels = { watchlist: '自选', preferences: '偏好', configuration: '配置', credential: '凭据' }
      const writeStorageKey = 'dsh-stock-assistant:unconfirmed-writes', writes = new Map()
      const writePollDelays = [2, 5, 15].map(seconds => seconds * 1000)
      let writeTimer, pollIndex = 0
      try {
        for (const { key, id } of JSON.parse(window.sessionStorage?.getItem(writeStorageKey) || '[]')) {
          if (Object.hasOwn(writeLabels, key) && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) writes.set(key, { key, id, status: 'unknown' })
        }
      } catch {}
      function publishWrites() {
        const pendingWrites = [...writes.values()].map(({ key, id, status, flight }) => ({ label: writeLabels[key], id, status, querying: !!flight }))
        patch({ pendingWrites })
      }
      publishWrites()
      function persistWrites() {
        try {
          const store = window.sessionStorage
          if (writes.size) store?.setItem(writeStorageKey, JSON.stringify([...writes.values()].map(({ key, id }) => ({ key, id }))))
          else store?.removeItem(writeStorageKey)
          return true
        } catch { return false }
      }
      function forgetWrite(row) {
        if (writes.get(row.key) !== row) return
        writes.delete(row.key); persistWrites(); publishWrites()
        if (!writes.size) { clearTimeout(writeTimer); writeTimer = null; pollIndex = 0 }
      }
      function scheduleWriteCheck() {
        if (disposed || !snapshotVisible() || writeTimer != null || pollIndex >= writePollDelays.length || ![...writes.values()].some(row => row.status === 'pending')) return
        writeTimer = setTimeout(() => { writeTimer = null; void reconcileWrites() }, writePollDelays[pollIndex++])
      }
      function writeStatusError(row) {
        const status = row.status === 'pending' ? '已受理，正在等待结果' : '结果未知，无法确认是否已提交'
        return Object.assign(new Error(`${writeLabels[row.key]}写入${status}；请查询原操作，不要重复提交。`), { code: 'WRITE_UNCONFIRMED' })
      }
      function checkWrite(row) {
        if (row.flight) return row.flight
        row.flight = api(`/operation?${new URLSearchParams({ operationId: row.id })}`).then(reply => {
          if (reply?.operationId !== row.id || !['pending', 'committed', 'failed', 'unknown'].includes(reply.status)) return { status: 'unknown' }
          return reply
        }, () => ({ status: 'unknown' })).then(async reply => {
          if (disposed || writes.get(row.key) !== row) return { status: 'unknown' }
          row.status = reply.status
          if (row.status === 'committed' || row.status === 'failed') {
            forgetWrite(row)
            if (!row.attached) {
              if (row.status === 'committed') {
                if (state.errorCode === 'WRITE_UNCONFIRMED') clearOperationError(row.key)
                patch({ view: { ...state.view, notice: `此前的${writeLabels[row.key]}写入已确认提交。` } })
                await loadPageSnapshot({ fresh: true })
              } else patch({ error: reply.error?.message || '此前的写入失败', errorKey: row.key, errorCode: reply.error?.code || 'WRITE_FAILED' })
            }
          }
          return reply
        }).finally(() => { row.flight = null; if (!disposed) { publishWrites(); scheduleWriteCheck() } })
        publishWrites()
        return row.flight
      }
      function reconcileWrites() {
        if (disposed || !snapshotVisible()) return Promise.resolve()
        return Promise.all([...writes.values()].filter(row => row.status !== 'sending').map(checkWrite))
      }
      function stopTrackingWrite(id) {
        const row = [...writes.values()].find(row => row.id === id)
        if (row?.status !== 'unknown' || row.flight) return
        forgetWrite(row)
        if (state.errorCode === 'WRITE_UNCONFIRMED') clearOperationError(row.key)
      }
      async function checkPreviousWrite(row) {
        if (row.status === 'sending') throw Object.assign(new Error(`此前的${writeLabels[row.key]}写入仍在发送，本次未提交。`), { code: 'WRITE_IN_PROGRESS' })
        const previous = await checkWrite(row)
        if (previous.status === 'failed') throw Object.assign(new Error(previous.error?.message || '此前的写入失败'), { code: previous.error?.code || 'WRITE_FAILED' })
        if (previous.status === 'committed') throw Object.assign(new Error(`此前的${writeLabels[row.key]}写入已确认，本次没有重复提交；请核对最新状态。`), { code: 'WRITE_ALREADY_COMMITTED' })
        throw writeStatusError(row)
      }
      async function submitWrite(key, body) {
        const existing = writes.get(key)
        if (existing) return checkPreviousWrite(existing)
        const row = { key, id: crypto.randomUUID(), status: 'sending', attached: true }
        writes.set(key, row)
        if (!persistWrites()) {
          writes.delete(key)
          throw Object.assign(new Error('浏览器无法记录操作编号，写入未发送。请检查站点存储权限或可用空间。'), { code: 'WRITE_TRACKING_UNAVAILABLE' })
        }
        publishWrites()
        try {
          let result
          try { result = await api('/' + key, 'POST', { ...body, operationId: row.id }) }
          catch (e) {
            if (!['TIMEOUT', 'NETWORK', 'CANCELLED', 'INVALID_RESPONSE', 'CREDENTIAL_OUTCOME_UNKNOWN'].includes(e.code)) { forgetWrite(row); throw e }
            if (disposed) throw e
          }
          if (disposed) throw Object.assign(new Error(REQUEST_CANCELLED_MESSAGE), { code: 'CANCELLED', cancelled: true })
          const valid = key === 'credential' ? typeof result?.present === 'boolean' : Number.isInteger(result?.revision)
          if (!result?.status && valid) { forgetWrite(row); return { result, operationId: row.id } }
          row.status = result?.status === 'pending' && result.operationId === row.id ? 'pending' : 'unknown'
          const reply = await checkWrite(row)
          if (reply.status === 'committed') return { result: reply.result, operationId: row.id }
          if (reply.status === 'failed') throw Object.assign(new Error(reply.error?.message || '写入失败'), { code: reply.error?.code || 'WRITE_FAILED' })
          throw writeStatusError(row)
        } finally { row.attached = false }
      }
      function assertDraftCurrent(draft) {
        if (draftConflict(draft, state.data)) throw Object.assign(new Error(DRAFT_CONFLICT_MESSAGE), { code: 'REVISION_CONFLICT' })
      }
      async function writeConfiguration(configuration, draft) {
        assertDraftCurrent(draft)
        const epoch = draft?.epoch ?? state.data?.serverEpoch
        try {
          return (await submitWrite('configuration', { ...configuration, expectedRevision: draft?.expectedRevision ?? state.data?.control?.revision, expectedServerEpoch: epoch })).result
        } catch (e) {
          if (e.code === 'REVISION_CONFLICT') {
            const latest = state.view.settingsDraft
            if (latest) updateView({ settingsDraft: { ...latest, conflict: true } })
            await loadPageSnapshot({ fresh: true })
          }
          throw e
        }
      }
      function acceptConfiguration(result, draft, configuration, keepRoutes) {
        if (draft.epoch !== state.data?.serverEpoch || disposed) return false
        const saved = state.data?.control, latest = state.view.settingsDraft
        if (saved.revision > result.revision) return false
        const changedWhileSaving = latest && latest !== draft && (latest.providers !== draft.providers || latest.routes !== draft.routes)
        const settingsDraft = latest && (keepRoutes || changedWhileSaving)
          ? { ...latest, expectedRevision: result.revision, epoch: draft.epoch, checkResults: [], probes: {} }
          : null
        const control = { ...saved, ...(saved.revision === result.revision ? {} : configuration), revision: result.revision }
        patch({ data: { ...state.data, control }, view: { ...state.view, settingsDraft } })
        return true
      }
      // 日周月与分时共用消费者和重试预算，展示缓存由各自的窗口管理。
      function chartContext(data, id, period) {
        return period === 'trend' ? JSON.stringify([data?.serverEpoch, data?.routingRevision, chartRouteEpoch(data, id, 'trend')]) : dailyChartContext(data, id)
      }
      function cancelChartReads() { for (const flight of chartFlights.values()) flight.controller.abort() }
      function reconcileChartReads(data, fromPageRead) {
        for (const flight of chartFlights.values()) {
          const context = chartContext(data, flight.id, flight.period)
          if (context === flight.context) continue
          if (fromPageRead && flight.calibrating && state.data?.serverEpoch === data.serverEpoch && state.data?.routingRevision === data.routingRevision) flight.context = context
          else flight.controller.abort()
        }
      }
      function waitForChart(ms, signal) {
        return new Promise(resolve => {
          const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
          const timer = setTimeout(done, ms)
          signal.addEventListener('abort', done, { once: true })
        })
      }
      // 完成、失败和中止共用同一出口。单个消费者可以立即离开，最后一个离开才中止底层请求。
      function joinChart(flight, signal) {
        return new Promise((resolve, reject) => {
          const finish = (value, error) => {
            flight.consumers.delete(finish)
            signal?.removeEventListener('abort', leave)
            if (error) reject(error); else resolve(value)
          }
          const leave = () => { finish(); if (!flight.consumers.size) flight.controller.abort() }
          flight.consumers.add(finish)
          signal?.addEventListener('abort', leave, { once: true })
        })
      }
      function shareChart(id, period, signal, work) {
        const key = klineKeyOf(id, period), context = chartContext(state.data, id, period)
        const existing = chartFlights.get(key)
        if (existing?.context === context) return joinChart(existing, signal)
        existing?.controller.abort()
        if (period !== 'trend' && state.klineKey !== key) chartFlights.get(state.klineKey)?.controller.abort()
        const flight = { id, period, context, controller: new AbortController(), consumers: new Set() }
        chartFlights.set(key, flight)
        const finish = (value, error) => {
          if (chartFlights.get(key) !== flight) return
          chartFlights.delete(key)
          for (const consumer of flight.consumers) consumer(value, error)
        }
        flight.controller.signal.addEventListener('abort', () => finish(), { once: true })
        const result = joinChart(flight, signal)
        work(flight).then(value => finish(value), error => finish(undefined, error))
        return result
      }
      const retryableChartError = error => ['RATE_LIMIT', 'NETWORK', 'TIMEOUT'].includes(error.code)
      function chartBackoff(error) { return Math.max(retryableChartError(error) ? 4 * 1000 : 0, error.retryAfterMs || 0) }
      async function readChart(flight, force) {
        const { id, period, controller: { signal } } = flight
        const trend = period === 'trend', limit = trend ? TREND_LIMIT : KLINE_HISTORY_LIMIT
        const url = `/kline?${new URLSearchParams({ securityId: id, period, limit: String(limit), ...(force && !trend ? { force: '1' } : {}) })}`
        let calibrated = false
        const calibrate = async () => {
          calibrated = true; flight.calibrating = true
          try { await loadPageSnapshot({ fresh: true }) } finally { flight.calibrating = false }
        }
        for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
          const cooldownKey = `${klineKeyOf(id, period)}|${flight.context}`
          const delay = Math.max(0, (chartCooldowns.get(cooldownKey) || 0) - Date.now())
          if (delay || (!trend && !attempt)) await waitForChart(delay, signal)
          if (signal.aborted) return
          chartCooldowns.delete(cooldownKey)
          let result
          try { result = await api(url, 'GET', undefined, signal) }
          catch (error) {
            if (signal.aborted || error.cancelled) return
            const wait = chartBackoff(error)
            if (wait) chartCooldowns.set(cooldownKey, Date.now() + wait)
            if (!attempt && error.code === 'ROUTE_CONFLICT') {
              await calibrate()
              if (!state.dataError) continue
            }
            if (!attempt && !trend && retryableChartError(error)) continue
            throw error
          }
          if (signal.aborted) return
          const matches = () => result.serverEpoch === state.data?.serverEpoch && result.routingRevision === state.data?.routingRevision && (result.routeEpoch ?? 0) === (chartRouteEpoch(state.data, id, trend ? 'trend' : 'kline') ?? 0)
          if (matches()) return result
          if (!calibrated) await calibrate()
          if (signal.aborted) return
          if (matches()) return result
          if (trend) throw Object.assign(new Error('行情来源已变化，请稍后重试'), { staleTrend: true })
          if (state.dataError || attempt) return result
        }
      }
      // 趋势数据活在闭包里, 不在 state 里: 借 patch({}) 伪造"state 变了"会把整个面板重渲染一遍,
      // 而真正需要更新的是浮窗折线与详情分时, 所以给它一条独立订阅通道
      const trendListeners = new Set()
      let trendRevision = 0
      const bumpTrend = () => { if (disposed) return; trendRevision += 1; for (const fn of [...trendListeners]) fn() }
      function trendContext(securityId) { return chartContext(state.data, securityId, 'trend') }
      function getTrend(securityId) {
        const entry = trends.get(securityId)
        return entry?.context === trendContext(securityId) ? entry.view : undefined
      }
      function trendDelay(securityId) { return Math.max(0, (trends.get(securityId)?.nextAt ?? 0) - Date.now()) }
      // 分时横轴的时区只有一个来源: 自选条目的 timezone, 候选标的按 securityId 里的市场查 markets 元数据
      function trendZoneOf(securityId) {
        const item = state.data?.control?.watchlist?.items?.[securityId]
        if (item?.timezone) return item.timezone
        return state.data?.markets?.[String(securityId).split(':')[0]]?.timezone || DEFAULT_TIMEZONE
      }
      function updateTrendQuote(securityId, timezone, quoteEntry) {
        const entry = trends.get(securityId), real = entry?.real, quote = quoteEntry?.quote
        if (!real?.sessionDate || entry.context !== trendContext(securityId)) return
        // 报价的 routeEpoch 属于行情路由, 分时的 routeEpoch 属于分时路由: 不是同一维度, 不能直接比较
        if (quoteEntry?.health !== 'ok' || quote?.securityId !== securityId || quote.routingRevision !== real.routingRevision || quote.timestampKind !== 'trade' || quote.sessionState !== 'trading') return
        const now = Date.now(), at = timestampOf(quote.quoteAt), receivedAt = timestampOf(quote.receivedAt), close = finiteOr(quote.last)
        if (!(close > 0 && Number.isFinite(close)) || at == null || receivedAt == null || at > receivedAt || receivedAt > now || now - at >= MINUTE_MS || now - receivedAt >= MINUTE_MS) return
        const timeZone = timezone || DEFAULT_TIMEZONE
        const day = new Intl.DateTimeFormat('en-CA', { timeZone })
        if (day.format(now) !== real.sessionDate || day.format(at) !== real.sessionDate) return
        const realAt = timestampOf(real.candles.at(-1)?.at)
        if (realAt == null || at <= realAt || at <= (entry.lastQuoteAt ?? 0)) return
        if (!addTrendPoint(entry, at, close, timeZone)) return
        entry.lastQuoteAt = at
        entry.view = { ...entry.view, candles: displayTrendCandles(entry) }
        bumpTrend()
      }
      function addTrendPoint(entry, at, close, timeZone) {
        const minute = trendMinute(at)
        const held = entry.tail.get(minute)
        if (held && held.at >= at / 1000) return false
        entry.tail.set(minute, trendPricePoint(at, close, timeZone))
        return true
      }
      function displayTrendCandles(entry) {
        const candles = entry.real.candles.slice()
        const last = candles.at(-1)
        for (const [minute, point] of [...entry.tail].sort(([a], [b]) => a - b)) {
          if (last && minute === trendMinute(timestampOf(last.at))) candles[candles.length - 1] = { ...last, at: point.at, close: point.close }
          else candles.push(point)
        }
        return candles
      }
      function loadTrend(securityId, signal, manual = false) {
        if (signal?.aborted || !securityId || disposed || !state.data || (state.paused && !manual) || doc.visibilityState === 'hidden') return Promise.resolve()
        const key = klineKeyOf(securityId, 'trend'), context = trendContext(securityId)
        const current = trends.get(securityId)
        if (!chartFlights.has(key) && current?.context === context && trendDelay(securityId)) return Promise.resolve(current.view)
        return shareChart(securityId, 'trend', signal, async flight => {
          const entry = current?.context === context ? current : { context, nextAt: 0 }
          trends.set(securityId, entry)
          const held = entry.view
          const restore = () => { entry.view = held; bumpTrend() }
          flight.controller.signal.addEventListener('abort', restore, { once: true })
          entry.view = { ...held, loading: !held?.candles?.length }
          bumpTrend()
          try {
            const result = await readChart(flight, false)
            if (!result || flight.controller.signal.aborted) return
            if (entry.context !== flight.context) { entry.context = flight.context; entry.real = null; entry.view = null }
            const appended = result.offline?.appended || 0
            const candles = sanitizeCandles(appended ? result.candles.slice(0, -appended) : result.candles)
            const previous = entry.real, lastAt = timestampOf(candles.at(-1)?.at)
            const previousAt = timestampOf(previous?.candles.at(-1)?.at)
            if (previous?.candles.length && (!candles.length || !result.sessionDate || result.sessionDate < previous.sessionDate || (lastAt != null && previousAt != null && lastAt < previousAt))) {
              entry.view = { ...entry.view, loading: false, error: result.offline?.reason || '分时未返回更新数据', errorCode: '' }
              return entry.view
            }
            if (!previous || previous.sessionDate !== result.sessionDate) {
              entry.tail = new Map()
              entry.lastQuoteAt = null
            }
            if (!previous?.candles.length || !result.offline || previous.sessionDate !== result.sessionDate || lastAt > previousAt) {
              const last = candles.at(-1), previousLast = previous?.candles.at(-1)
              const coversLast = last && (!previousLast || ['at', 'open', 'high', 'low', 'close', 'volume', 'avg'].some(key => last[key] !== previousLast[key]))
              entry.real = { ...result, candles }
              for (const minute of entry.tail.keys()) {
                if (minute < trendMinute(lastAt) || (coversLast && minute === trendMinute(lastAt))) entry.tail.delete(minute)
              }
            }
            if (appended && entry.real.candles.length && lastAt != null) {
              for (const point of result.candles.slice(-appended)) {
                const at = timestampOf(point.at), close = finiteOr(point.close)
                if (at == null || trendMinute(at) <= trendMinute(lastAt) || !Number.isFinite(close) || close <= 0) continue
                // 服务端补点已按市场时区算好纵轴时刻, 这里必须用同一时区重建本地补点, 否则币安(UTC)会整体偏 8 小时
                addTrendPoint(entry, at, close, trendZoneOf(securityId))
              }
            }
            const display = displayTrendCandles(entry)
            const offline = result.offline ? { ...result.offline, appended: display.length - entry.real.candles.length } : undefined
            entry.view = { ...entry.real, candles: display, offline, loading: false, error: offline?.reason || '', errorCode: '' }
          } catch (error) {
            if (flight.controller.signal.aborted) return
            if (entry.context !== flight.context) { entry.context = flight.context; entry.real = null; entry.view = null }
            entry.view = { ...entry.view, candles: entry.view?.candles ?? null, loading: false, error: error.message || '分时不可用', errorCode: error.code || '' }
            entry.retryAt = Date.now() + chartBackoff(error)
            entry.nextAt = Math.max(entry.retryAt, Date.now() + (error.staleTrend ? TREND_RETRY_MS : MINUTE_MS))
          } finally {
            flight.controller.signal.removeEventListener('abort', restore)
            if (!flight.controller.signal.aborted) {
              if (!(entry.nextAt > Date.now())) entry.nextAt = Date.now() + MINUTE_MS
              bumpTrend()
            }
          }
          return entry.view
        })
      }
      function retryTrend(securityId, signal) {
        const entry = trends.get(securityId)
        if (entry?.context === trendContext(securityId) && entry.view?.error) {
          if (entry.retryAt > Date.now()) return Promise.resolve(entry.view)
          entry.nextAt = 0
        }
        return loadTrend(securityId, signal, true)
      }
      const runtime = {
        getSnapshot: () => state,
        getScrollTop: () => scrollTop,
        setScrollTop(value) { scrollTop = value },
        subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn) },
        // 纯数字快照: 引用恒定, 订阅者只在真的落点或换窗时重渲染
        subscribeTrend(fn) { trendListeners.add(fn); return () => trendListeners.delete(fn) },
        trendRevision: () => trendRevision,
        // 趋势落点的唯一通知入口: 落点由 loadTrend/updateTrendQuote 等内部动作触发
        bumpTrend,
        loadTrend, getTrend, trendDelay, trendContext, updateTrendQuote, retryTrend,
        updateView, api, action, applySnapshot, loadPageSnapshot, reconcileWrites, stopTrackingWrite,
        setFloatingOpen(open) { if (floatingOpen !== open) { floatingOpen = open; visible() } },
        // 横幅只能由产生它的动作重试或用户关闭清除, 数据面刷新不得代用户做这个决定
        clearError() { patch({ error: '', errorCode: '', errorKey: '' }) },
        clearDataError() { patch({ dataError: '' }) },
        // 数据源异常横幅的已读只记失败记录当时的时刻, 不记"已看过这个源": 该实例下次刷新成功就清零, 再失败仍要提醒
        dismissSourceFailure(id, at) {
          const sourceNotice = { ...(state.view.sourceNotice || {}), [id]: at }
          updateView({ sourceNotice: Object.fromEntries(Object.entries(sourceNotice).filter(([key, seenAt]) => key !== id || seenAt > 0)) })
        },
        // 详情只有一个入口: 面板/邻移/悬浮窗都走这里。
        // 面板不在前台时"打开详情"点了没反应, 所以先 selectPanel; 草稿由 updateView 在 detailId 变更处统一清。
        // 不预载 K 线: KlineView 的加载 effect 会在 detailId 变化时自己发起, 预载只会让同一 key 请求两遍。
        openDetail(securityId) {
          const config = state.data?.control, item = config?.watchlist?.items?.[securityId] || state.view.browsePeek?.[securityId]
          if (!item) return
          layout.selectPanel?.(PANEL_ID)
          updateView({ view: 'list', detailId: securityId, selectedId: securityId, overlay: 'detail' })
          // 这里必须经 this 调用同对象的成员, 所以 openDetail 只能以 runtime.openDetail(...) 形式使用
          this.refresh([{ id: item.id, exchange: item.exchange, code: item.code, officialName: item.officialName, priceScale: item.priceScale }]).catch(() => {})
        },
        setPaused(value) { patch({ paused: value }); sendDemand(); if (value) cancelChartReads(); else invalidateSnapshot() },
        search: scheduleSearch,
        composition(value) { composing = value; patch({ composing: value }); if (!value) scheduleSearch(state.view.query) },
        async loadBrowse(market, offset, quiet = false) {
          if (!browseVisible()) return
          if (browseFlight?.market === market && browseFlight.offset === offset) return browseFlight.pending
          clearTimeout(browseTimer); browseFlight?.abort()
          const controller = new AbortController(), gen = generation, epoch = state.data?.serverEpoch, revision = state.data?.routingRevision
          const flight = browseFlight = { market, offset, abort: () => controller.abort() }
          const current = () => browseVisible() && gen === generation && browseFlight === flight && epoch === state.data?.serverEpoch && revision === state.data?.routingRevision
          const samePage = state.view.browseMarket === market && state.view.browseOffset === offset
          const held = state.view.browseOverview
          const overview = held?.market === market && held.epoch === epoch && held.revision === revision ? held : null
          clearOperationError('browse')
          patch({ busy: { ...state.busy, browse: !quiet || !samePage || !state.view.browseRows }, view: { ...state.view, ...(!samePage ? { browseRows: null, browseTotal: 0, browseOverview: null, browseSyncing: false, browseSyncError: null, browseStale: false, browseProgress: null, browseComplete: false } : {}), browseMarket: market, browseOffset: offset } })
          flight.pending = api(`/browse?${new URLSearchParams({ market, offset: String(offset), limit: String(BROWSE_PAGE) })}`, 'GET', undefined, controller.signal).then(result => {
            if (!current() || (result.serverEpoch != null && result.serverEpoch !== epoch) || (result.routingRevision != null && result.routingRevision !== revision)) return
            const syncing = !!result.syncing, error = result.syncError ?? null, rows = result.items ?? []
            // 只有同一页的旧行能顶替未完成的空结果；完整目录确实清空时必须反映删除。
            const keep = samePage && state.view.browseRows?.length && !rows.length && (syncing || error)
            updateView({ browseRows: keep ? state.view.browseRows : rows, browseTotal: keep ? state.view.browseTotal : result.total ?? 0,
              browseStale: !!(keep || result.stale), browseSyncing: syncing, browseSyncError: error, browseProgress: syncing ? result.progress ?? null : null,
              browseComplete: result.complete === true, browseOverview: result.overview ? { market, epoch, revision, data: result.overview } : offset > 0 || keep ? overview : null })
            if (syncing && current()) browseTimer = setTimeout(() => {
              if (browseVisible() && state.view.browseMarket === market && state.view.browseOffset === offset && state.view.browseSyncing) runtime.loadBrowse(market, offset, true).catch(() => {})
            }, Math.max(BROWSE_SYNC_POLL_MS, result.retryAfterMs || 0))
          }).catch(e => {
            if (!current() || e.cancelled) return
            if (e.snapshot) applySnapshot(e.snapshot)
            if (!current()) return
            patch({ error: e.message, errorCode: e.code || '', errorKey: 'browse', view: { ...state.view, browseSyncing: false, browseProgress: null } })
            throw e
          }).finally(() => {
            if (browseFlight === flight) { browseFlight = null; patch({ busy: { ...state.busy, browse: false } }) }
          })
          return flight.pending
        },
        async mutate(actionName, payload) {
          return action('write', async () => {
            const epoch = state.data?.serverEpoch, until = Date.now() + 8 * 1000
            const { result, operationId } = await submitWrite('watchlist', { expectedRevision: state.data?.control?.revision ?? 0, action: actionName, payload })
            if (!disposed && state.data?.serverEpoch === epoch) {
              if (actionName === 'remove' && result?.unchanged === false && Date.now() < until) {
                patch({ undo: { removeOperationId: operationId, until } }); clearTimeout(undoTimer)
                undoTimer = setTimeout(() => patch({ undo: null }), until - Date.now())
              }
              if (state.data?.control && Number.isInteger(result?.revision)) patch({ data: { ...state.data, control: { ...state.data.control, revision: Math.max(state.data.control.revision, result.revision) } } })
              if (actionName === 'restore') patch({ undo: null })
            }
            await loadPageSnapshot({ fresh: true }); return result
          }, 'watchlist')
        },
        // 板块云图: 只有沪深有来源, 无路由时服务端回 NO_ROUTE, 这里翻成"暂无板块数据"
        async loadFlow(market) {
          patch({ flowFetching: true, flow: { market, items: [], error: '' } })
          try {
            const board = await api(`/flow?market=${encodeURIComponent(market)}`, 'GET')
            if (!disposed) patch({ flow: { ...board, market, items: board?.items ?? [], error: '' } })
          } catch (error) {
            if (!disposed) patch({ flow: { market, items: [], error: error?.code === 'NO_ROUTE' ? '' : (error?.message || '板块数据获取失败'), unavailable: error?.code === 'NO_ROUTE' } })
          } finally { if (!disposed) patch({ flowFetching: false }) }
        },
        // 快讯(7x24): 只读, 不占写队列; since 为 null 表示取最新一批。
        // 结果落到 state.info, 由快讯视图直接渲染; 失败也写进同一处, 让视图能就地报错
        async loadInfo(since = null) {
          patch({ infoFetching: true, info: { ...(state.info || {}), error: '' } })
          try {
            const feed = await api(`/info${since === null ? '' : `?since=${encodeURIComponent(since)}`}`, 'GET')
            // 增量拉取时把新条目并到已有列表前面, 并去重: since 只保证"比它新", 不保证不重复
            const merged = since === null ? (feed?.items ?? []) : [...(feed?.items ?? []), ...((state.info?.items) ?? [])].filter((item, index, all) => all.findIndex(other => other.id === item.id) === index)
            merged.sort((a, b) => b.at - a.at)
            if (!disposed) patch({ info: { ...feed, items: merged, error: '' } })
          } catch (error) {
            if (!disposed) patch({ info: { ...(state.info || {}), items: state.info?.items ?? [], error: error?.message || '快讯获取失败' } })
          } finally { if (!disposed) patch({ infoFetching: false }) }
        },
        // 组合导出导入: 落盘由页面完成(文件选择/下载), runtime 只负责与服务端往返
        // 导出是只读, 不占写队列: 它没有副作用, 失败也不该留下待核对的写入记录
        async exportPortfolio() {
          // api() 已解包到 data; 导出路由回的是组合文件本身
          return await api('/portfolio-export', 'GET')
        },
        async importPortfolio(file) {
          // 导入是整体替换语义: 成功后必须重取快照, 不能只打版本号补丁
          return action('write', async () => {
            const { result } = await submitWrite('portfolio-import', { file })
            await loadPageSnapshot({ fresh: true })
            return result
          }, 'write')
        },
        async refresh(securityIds) {
          const gen = generation
          const body = { expectedRoutingRevision: state.data?.routingRevision, ...(securityIds ? { securities: securityIds } : {}) }
          if (!securityIds) return action('refresh', async () => {
            const data = await api('/refresh', 'POST', body)
            if (gen === generation) applySnapshot(data, true)
          })
          const id = isDetailOverlay(state.view.overlay) ? state.view.detailId : null
          if (!securityIds.some(security => security.id === id) || peekFlight?.id === id) return
          peekFlight?.controller.abort()
          const controller = new AbortController(), flight = { id, controller }
          const epoch = state.data?.serverEpoch
          peekFlight = flight
          clearOperationError('peek')
          const current = () => !disposed && gen === generation && peekFlight === flight && !controller.signal.aborted
          function accept(data) {
            if (!data || data.serverEpoch !== epoch || data.routingRevision !== body.expectedRoutingRevision) return
            const items = data.control?.watchlist?.items || {}, entry = data.quotes?.[id]
            const quotes = Object.fromEntries(Object.entries(data.quotes || {}).filter(([key]) => Object.hasOwn(items, key)))
            applySnapshot({ ...data, quotes }, true)
            if (entry && !Object.hasOwn(items, id)) patch({ peekQuotes: { [id]: entry } })
          }
          try {
            const data = await api('/refresh', 'POST', body, controller.signal)
            if (current()) accept(data)
          } catch (e) {
            if (!current() || e.cancelled) return
            accept(e.snapshot)
            patch({ error: e.message, errorCode: e.code || '', errorKey: 'peek' })
            throw e
          } finally { if (peekFlight === flight) peekFlight = null }
        },
        preferences(patchValue) { return action('write', async () => {
          const epoch = state.data?.serverEpoch
          const { result } = await submitWrite('preferences', { expectedRevision: state.data?.control?.revision ?? 0, patch: patchValue })
          if (state.data?.serverEpoch === epoch && state.data?.control && state.data.control.revision <= result?.revision) patch({ data: { ...state.data, control: { ...state.data.control, revision: result.revision, preferences: { ...state.data.control.preferences, ...patchValue } } } })
          await loadPageSnapshot({ fresh: true })
        }, 'preferences') },
        configuration: (configuration, { keepRoutes = false, baseline } = {}) => action('configuration', async () => {
          const draft = baseline || draftForView(state.view.settingsDraft, state.data)
          const result = await writeConfiguration(configuration, draft)
          if (Number.isInteger(result?.revision)) acceptConfiguration(result, draft, configuration, keepRoutes)
          await loadPageSnapshot({ fresh: true })
        }),
        // 凭据引用的合法前提是"已被某个数据源声明", 而声明可能还在草稿里: 先落配置再写凭据,
        // 用户按自然顺序(填引用名→填密钥→保存密钥)即可, 不必先单独点一次"保存数据源"
        saveCredential({ ref, value, providers, routes }) {
          return action('credential', async () => {
            const existing = writes.get('credential') || writes.get('configuration')
            if (existing) return checkPreviousWrite(existing)
            const saved = state.data?.control, draft = draftForView(state.view.settingsDraft, state.data)
            assertDraftCurrent(draft)
            const expectedServerEpoch = draft.epoch
            let expectedRoutingRevision = state.data?.routingRevision
            const conflict = () => Object.assign(new Error(DRAFT_CONFLICT_MESSAGE), { code: 'REVISION_CONFLICT' })
            const configurationSaved = !!saved && (JSON.stringify(saved.providers) !== JSON.stringify(providers) || JSON.stringify(saved.routes) !== JSON.stringify(routes))
            if (configurationSaved) {
              const configuration = { providers, routes }
              const result = await writeConfiguration(configuration, draft)
              if (result && !acceptConfiguration(result, draft, configuration, true)) throw conflict()
              const data = await loadPageSnapshot({ fresh: true })
              if (!data || !Number.isInteger(result?.revision)) throw Object.assign(new Error('配置已保存，凭据未写入。请刷新并核对数据源后再保存凭据。'), { code: 'SNAPSHOT_UNCONFIRMED' })
              if (data.serverEpoch !== expectedServerEpoch || data.control?.revision !== result.revision || state.data?.control?.revision !== result.revision) throw conflict()
              expectedRoutingRevision = data.routingRevision
            }
            if (disposed || state.data?.serverEpoch !== expectedServerEpoch || state.data?.routingRevision !== expectedRoutingRevision) throw conflict()
            const { result } = await submitWrite('credential', { ref, value, expectedServerEpoch, expectedRoutingRevision })
            await loadPageSnapshot({ fresh: true })
            return { ...result, configurationSaved }
          })
        },
        sync: market => action('sync', async () => {
          const gen = generation, epoch = state.data?.serverEpoch, revision = state.data?.routingRevision
          const results = await api('/catalog-sync', 'POST', { market, expectedRoutingRevision: revision })
          if (gen !== generation || epoch !== state.data?.serverEpoch || revision !== state.data?.routingRevision) return
          const catalog = results.find(item => item.capability === 'catalog')
          if (catalog && browseVisible() && state.view.browseMarket === market) {
            cancelBrowse()
            updateView({ browseSyncing: !!catalog.pending, browseSyncError: catalog.ok ? null : catalog.error, browseProgress: null })
            if (catalog.pending) runtime.loadBrowse(market, state.view.browseOffset, true).catch(() => {})
          }
          invalidateSnapshot()
          return results
        }),
        check: configuration => action('check', () => api('/provider-check', 'POST', configuration)),
        switchPrimary: routeId => action('switch', async () => { const data = await api('/route-selection', 'POST', { routeId, target: 'primary', expectedRoutingRevision: state.data.routingRevision, expectedRouteEpoch: state.data.routeSelections[routeId].routeEpoch }); applySnapshot(data) }),
        setKlinePeriod(key) { patch({ klinePeriod: key }) },
        // 一键K线路由: 已启用市场(verified 且 quotes 路由存在即视为启用)逐一生成 (market,'kline') 草稿;
        // 主源=该市场 quotes 主源(支持 kline 的备选优先), 备源=支持 kline 的其他启用实例;已存在 kline 路由的市场跳过。
        async commitConfiguration({ providers, routes, notice }) {
          await action('configuration', async () => {
            const draft = state.view.settingsDraft || configurationDraft(state.data)
            assertDraftCurrent(draft)
            const denied = new Set(), untested = new Set()
            // 主备共用同一目标探针。剪枝只删除或重排已知目标，无需重测。
            // 每个能力单独一批: 分时同样要体检, 单批目标数也留在请求预算之内
            const capabilities = CHECK_CAPABILITIES.filter(capability => routes.some(route => route.capability === capability))
            for (const route of routes) for (const id of [route.primaryInstanceId, ...route.fallbackInstanceIds]) untested.add(`${id}:${route.capability}:${route.market}`)
            try {
              for (const [index, capability] of capabilities.entries()) {
                assertDraftCurrent(draft)
                patch({ checkProgress: `${CAPABILITY_LABELS[capability]}：检查中…（${index + 1}/${capabilities.length}）` })
                const { checks } = await api('/provider-check', 'POST', { providers, routes, capabilities: [capability] })
                for (const check of checks) {
                  const key = `${check.providerInstanceId}:${check.capability}:${check.market}`
                  if (check.status === 'skipped' || !untested.delete(key)) continue
                  // 分时可能只有单源,一次探针失败就剪掉等于关掉分时;探测它但不据结果剪枝
                  if (check.status !== 'ready' && check.capability !== 'trend') denied.add(key)
                }
              }
              const configuration = { providers, routes: pruneDeniedTargets(routes, denied) }
              const result = await writeConfiguration(configuration, draft)
              if (Number.isInteger(result?.revision)) acceptConfiguration(result, draft, configuration, false)
              if (draft.epoch !== state.data?.serverEpoch) return
              const details = [denied.size && `${denied.size} 项探针失败`, untested.size && `${untested.size} 项目标未测`].filter(Boolean)
              updateView({ view: 'list', notice: details.length ? `${notice}（${details.join('；')}）` : notice })
              await loadPageSnapshot({ fresh: true })
            } finally { patch({ checkProgress: null }) }
          })
        },
        // 一键启用: 按当前草稿里已启用的实例补全缺失的市场能力路由
        async oneClickKline() {
          const draft = state.view.settingsDraft || configurationDraft(state.data)
          const routes = bootstrapRoutes({ adapters: state.data.adapters, providers: draft.providers, routes: draft.routes, markets: state.data.markets })
          if (routes.length === draft.routes.length) { updateView({ view: 'list', notice: '无需新增能力路由，本次未探测可用性。' }); return }
          await this.commitConfiguration({ providers: draft.providers, routes, notice: `已新增 ${routes.length - draft.routes.length} 项能力路由` })
        },
        // 推荐配置是内置默认矩阵: 应用只落库, 不探针也不剪枝。探针失败常是上游抖动,
        // 拿它删路由等于替用户永久放弃市场; 真实可用性交给独立的「检查推荐配置」
        async applyRecommended() {
          const suggested = state.data?.suggested
          if (!suggested?.providers?.length) { patch({ error: '推荐配置不可用', errorCode: '', errorKey: 'configuration' }); return }
          await action('configuration', async () => {
            const draft = state.view.settingsDraft || configurationDraft(state.data)
            assertDraftCurrent(draft)
            const configuration = { providers: suggested.providers, routes: suggested.routes }
            const result = await writeConfiguration(configuration, draft)
            if (Number.isInteger(result?.revision)) acceptConfiguration(result, draft, configuration, false)
            if (draft.epoch !== state.data?.serverEpoch) return
            const markets = new Set(suggested.routes.map(route => route.market)).size
            // 应用完关掉设置页: 提示落在列表上, 用户不用自己找关闭按钮
            updateView({ view: 'list', overlay: null, recommendedCheck: null, notice: `已应用推荐配置（${markets} 个市场 · ${suggested.routes.length} 条能力路由，未探测）；在「设置 → 检查推荐配置」验证上游真实可用性` })
            await loadPageSnapshot({ fresh: true })
          })
        },
        // 检查推荐配置: 对内置矩阵逐能力拉一次真实数据, 不写配置。
        // 中途失败保留已完成的部分诊断(与服务端预算用完时的语义一致), 错误仍向上抛给横幅
        async checkRecommended() {
          const suggested = state.data?.suggested
          if (!suggested?.providers?.length) { patch({ error: '推荐配置不可用', errorCode: '', errorKey: 'check' }); return }
          await action('checkRecommended', async () => {
            const capabilities = CHECK_CAPABILITIES.filter(capability => suggested.routes.some(route => route.capability === capability))
            const checks = []
            let failure = null
            try {
              for (const [index, capability] of capabilities.entries()) {
                patch({ checkProgress: `检查推荐配置：${CAPABILITY_LABELS[capability]}（${index + 1}/${capabilities.length}）…` })
                try {
                  const { checks: batch } = await api('/provider-check', 'POST', { providers: suggested.providers, routes: suggested.routes, capabilities: [capability] })
                  checks.push(...batch)
                } catch (e) {
                  if (e.cancelled) throw e
                  failure = e
                  break
                }
              }
              if (checks.length) updateView({ recommendedCheck: summarizeRecommendedCheck(checks, Date.now()) })
              if (failure) throw failure
            } finally { patch({ checkProgress: null }) }
          })
        },
        // kline 数据流: 详情视图触发;force=true 走 ?force=1 让服务端跳缓存读;结果入 state 供 KlineView 汇合灌入。
        // 复用同一份 state 前要看它有多旧: 只比 securityId|period 会让开着的页面拿昨天的分时当实时。
        loadKline(securityId, period, force = false, signal) {
          if (period === 'trend') return loadTrend(securityId, signal, force)
          if (disposed || signal?.aborted || (state.paused && !force) || doc.visibilityState === 'hidden') return Promise.resolve()
          const key = klineKeyOf(securityId, period), context = dailyChartContext(state.data, securityId)
          const held = state.klineKey === key && state.klineContext === context ? state.kline : null
          const maxAge = KLINE_MAX_AGE[period] ?? 0
          if (!chartFlights.has(key) && !force && held?.candles && Date.now() - (held.loadedAt || 0) < maxAge) return Promise.resolve(held)
          return shareChart(securityId, period, signal, async flight => {
            const restore = () => patch({ kline: held })
            flight.controller.signal.addEventListener('abort', restore, { once: true })
            patch({ klineKey: key, klineContext: context, kline: { ...held, loading: !held?.candles, error: '', candles: held?.candles ?? null } })
            try {
              const result = await readChart(flight, force)
              if (!result || flight.controller.signal.aborted) return
              const kline = { ...result, loading: false, error: '', loadedAt: Date.now(), candles: sanitizeCandles(result.candles) }
              patch({ klineContext: flight.context, kline })
              return kline
            } catch (error) {
              if (flight.controller.signal.aborted) return
              patch({ klineContext: flight.context, kline: { loading: false, error: error.message || 'K线加载失败', errorCode: error.code || '', candles: null } })
              throw error
            } finally { flight.controller.signal.removeEventListener('abort', restore) }
          })
        },
        // key 不匹配说明是上标的一轮结果, 交给当前轮的 effect 灌
        getKlineResult(securityId, period) {
          if (period === 'trend') return getTrend(securityId)
          return state.klineKey === klineKeyOf(securityId, period) && state.klineContext === dailyChartContext(state.data, securityId) && state.kline?.candles ? state.kline : null
        },
        dispose() {
          if (disposed) return
          clearTimeout(writeTimer)
          try { bus.publish({ type: 'watch-demand', pageId, generation: ++demandGeneration, active: false }) } catch {}
          disposed = true; generation++; queryGeneration++; cancelChartReads(); clearTimeout(timer); clearTimeout(undoTimer); clearTimeout(browseTimer); clearInterval(heartbeat); querying?.abort(); for (const c of requests.keys()) c.abort(); requests.clear()
          stopLayout(); stopBus(); doc.removeEventListener('visibilitychange', visible); cancelSnapshots(); scheduler.dispose(); subscribers.clear(); trendListeners.clear()
        },
      }
      const stopLayout = layout.panelInfo.subscribe(visible)
      const stopBus = bus.subscribe(message => { if (message?.type === 'invalidate') invalidateSnapshot() }, { onReset })
      doc.addEventListener('visibilitychange', visible)
      visible()
      return runtime
    }
    const React = require('react'), h = React.createElement, tools = require('@mzzsfy/dsh-common-tools/client')
    // 品种徽标节点: 只有场内基金带徽标, 普通股票返回 null 不产生空节点
    const speciesBadge = item => { const text = speciesBadgeOf(item); return text ? h('span', { className: 'ssb-species', title: '场内基金' }, text) : null }
    const NAV_ICON = { '股票': '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path d="M2 2v12h12M4 10l3-4 3 2 4-5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>' }
    if (window.__navicIcons !== undefined) window.__navicIcons.register(NAV_ICON)
    else if (Array.isArray(window.__navicIconQueue)) window.__navicIconQueue.push(NAV_ICON)
    else window.__navicIconQueue = [NAV_ICON]
    function PanelIcon({ size = 16, active }) {
      return h('svg', { viewBox: '0 0 16 16', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: active ? 1.8 : 1.4, 'aria-hidden': true }, h('path', { d: 'M2 2v12h12M4 10l3-4 3 2 4-5', strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }
    // 包住点击处理: 事件对象不会被当成业务参数透传, 而且要把 promise 交回去,
    // 调用方才能等写入成功再改本地 UI 状态
    const quiet = fn => (...args) => Promise.resolve().then(() => fn(...args)).catch(() => { })
    const signed = value => value == null ? '—' : `${Number(value) > 0 ? '+' : ''}${value}`
    // 悬停卡片的名称: 别名优先; 代号单独给一小号淡字, 不跟名称抢注意力
    const displayNameOf = item => item ? (item.alias || item.officialName) : ''
    const timeText = value => value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '未知'
    // 秒数转 1d2h3m4s: 值为 0 的段整段省略, 不留 0 占位
    const formatDuration = total => {
      const seconds = Math.max(0, Math.round(Number(total) || 0))
      let rest = seconds
      const parts = [['d', 86400], ['h', 3600], ['m', 60], ['s', 1]]
        .map(([unit, size]) => { const value = Math.floor(rest / size); rest -= value * size; return [value, unit] })
        .filter(([value]) => value > 0)
      return parts.length ? parts.map(([value, unit]) => `${value}${unit}`).join('') : '0s'
    }
    // 延迟口径: 交易中报秒差, 非交易时段报价停在收盘那刻, 报时间点而不是把收盘后的时长当延迟
    const TRADING_STATES = ['trading', 'auction']
    const delayText = quote => {
      if (!quote || quote.delayKind === 'unknown') return '未知'
      if (quote.delayKind === 'realtime') return '实时'
      // sessionState 缺失(如市场概览)时不据此推断休市, 只认 deriveDelay 给出的 closed
      const offline = quote.delayKind === 'closed' || (quote.sessionState && !TRADING_STATES.includes(quote.sessionState))
      if (offline) return `最后 ${String(timeText(quote.quoteAt)).split(' ').pop()}`
      return quote.delaySeconds == null ? '未知' : `延迟 ${formatDuration(quote.delaySeconds)}`
    }
    // 数据新鲜度: 取最旧报价的接收时间, 进入面板时用户能判断是否为缓存值
    const freshnessText = quotes => {
      const stamps = Object.values(quotes || {}).map(entry => Number(entry?.quote?.receivedAt)).filter(at => Number.isFinite(at))
      if (!stamps.length) return ''
      const age = Math.max(0, Math.round((Date.now() - Math.min(...stamps)) / 1000))
      return age < 3 ? '刚刚更新' : `${formatDuration(age)}前更新`
    }
    // 时刻解析: 行情时间可能是 ISO 串、毫秒或秒(unix), 缺失与坏值都返回 null(不能落成 0)
    const timestampOf = value => {
      if (value == null || value === '') return null
      const ms = typeof value === 'number' ? (value > 0 && value < 1e12 ? value * 1000 : value) : Date.parse(value)
      return Number.isFinite(ms) ? ms : null
    }
    // 悬浮窗的展示时刻与陈旧判定必须同源: 展示取自成一体的分时却用报价的接收时间判黄,
    // 会出现"图是新的、卡却标黄"的假告警, 几次之后用户就不再信这个颜色
    function floatFreshness({ mode, quoteTimes, liveQuoteTimes, trendAt, hasTrend = trendAt != null, quiet, now, refreshSeconds }) {
      const chart = mode === 'kline' && hasTrend
      const times = chart ? [trendAt] : quoteTimes
      const known = times.filter(at => at != null && at <= now)
      const active = chart ? (quiet ? [] : times) : liveQuoteTimes
      return {
        stamp: known.length ? Math.min(...known) : null,
        unknown: known.length !== times.length,
        stale: active.some(at => at != null && now - at > staleAfter(refreshSeconds)),
      }
    }
    // 展示用时刻: 当天只给时分秒, 跨天补日期——常驻窗挂过夜后, 只看得见时刻会读成今天的收盘。
    // now 只供测试钉住"今天", 生产按真实时钟
    const clockText = (value, now = Date.now()) => {
      // Number(null) 是 0, 会把缺失值渲染成 1970; 空值必须在进 Date 之前拦掉
      if (value == null || value === '') return ''
      const stamp = new Date(Number(value))
      if (Number.isNaN(stamp.getTime())) return ''
      const day = date => new Date(date).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })
      const time = stamp.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23' })
      return day(stamp) === day(now) ? time : `${day(stamp).slice(5)} ${time}`
    }
    // 多久没更新算可疑: 三倍刷新间隔, 下限两分钟; 低于它只是正常的轮询抖动
    const staleAfter = refreshSeconds => Math.max(2 * 60 * 1000, 3 * (Number(refreshSeconds) || 15) * 1000)
    // 抓取成功不代表有新行情。两类提醒在写入穿越状态或异动样本前都只认来源时间。
    function liveAlertQuote(entry, now, refreshSeconds) {
      const quote = entry?.quote
      if (entry?.health !== 'ok' || !quote || quote.delayKind === 'delayed' || quote.delayKind === 'closed') return false
      if (QUIET_STATES.has(quote.sessionState) || quote.sessionState === 'preopen') return false
      const at = priceTimeOf(quote)
      return at != null && at <= now && now - at <= staleAfter(refreshSeconds)
    }
    const priceTimeOf = quote => timestampOf(quote?.quoteAt)
    // 分时悬停: 按水平比例取最近一根, 越界夹到两端
    const sparkIndexAt = (ratio, count) => {
      if (!count) return -1
      const value = Number.isFinite(ratio) ? ratio : 0
      return Math.min(count - 1, Math.max(0, Math.round(value * (count - 1))))
    }
    // 分时时间标签: 分时来源多半直接给 HH:MM, 缺了才退回时间戳
    const candleTimeText = candle => {
      if (typeof candle?.time === 'string' && CLOCK.test(candle.time)) return candle.time
      const at = timestampOf(candle?.at)
      return at == null ? '' : new Date(at).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23' })
    }
    // 分时时间窗: 只维护可见区间, 纵轴随可见数据重算; 指针锚定缩放与拖动都走这些纯函数
    const SPARK_MIN_BARS = 8, SPARK_DRAG_THRESHOLD = 3, SPARK_RANGE_PAD = 0.02
    function sparkWindowOf({ total, start = 0, span = 0 }) {
      const count = Math.max(0, Math.trunc(Number(total)) || 0)
      if (!count) return { start: 0, span: 0, end: -1 }
      const width = Math.min(count, Math.max(1, Math.trunc(Number(span)) || count))
      const left = Math.min(Math.max(0, Math.trunc(Number(start)) || 0), count - width)
      return { start: left, span: width, end: left + width - 1 }
    }
    // span=0 是“全天”的哨兵: 全天不物化成当前根数, 否则新分钟到达后会被当成固定宽度而丢掉第一根
    function sparkNormalizeOf({ total, start, span }) {
      const frame = sparkWindowOf({ total, start, span })
      return frame.span >= total ? { start: 0, span: 0 } : { start: frame.start, span: frame.span }
    }
    function sparkZoomOf({ total, start, span, anchor, factor = 1 }) {
      const view = sparkWindowOf({ total, start, span })
      if (!view.span) return view
      const rate = Number(factor) || 1
      const floor = Math.max(1, Math.min(SPARK_MIN_BARS, view.span))
      const width = Math.min(total, Math.max(floor, Math.round(view.span * rate)))
      if (width === view.span) return view
      const point = Math.min(view.end, Math.max(view.start, Math.round(Number(anchor)) || view.start))
      const ratio = view.span <= 1 ? 0 : (point - view.start) / (view.span - 1)
      return sparkWindowOf({ total, start: Math.round(point - ratio * (width - 1)), span: width })
    }
    function sparkPanOf({ total, start, span, delta }) {
      return sparkWindowOf({ total, start: (Number(start) || 0) + (Number(delta) || 0), span })
    }
    // 新分钟到达: 全天继续全天, 停在历史就不动, 贴住尾部才滚动跟随
    function sparkFollowOf({ before, total, start, span }) {
      const old = sparkWindowOf({ total: before, start, span })
      if (!before || old.span >= before) return { start: 0, span: 0 }
      if (old.end < before - 1) return sparkNormalizeOf({ total, start: old.start, span: old.span })
      return sparkNormalizeOf({ total, start: total - old.span, span: old.span })
    }
    // 分时纵轴: 可见区间与昨收一起决定窗口; 一字板/涨停横盘时用数据量级给一个最小跨度, 避免退化成一条线
    // 最小跨度取「价格量级的 0.2%」与一个报价单位中的较大者: 用绝对值 1 打底会把 1e-5 级的小币压成水平线
    function sparkRangeOf({ values, preClose, scale = 2 }) {
      if (!values.length) return { low: 0, high: 1 }
      const base = finiteOr(preClose)
      const low = Math.min(...values), high = Math.max(...values)
      const all = Number.isFinite(base) ? [Math.min(low, base), Math.max(high, base)] : [low, high]
      const unit = 10 ** -scale
      const span = Math.max(all[1] - all[0], Math.abs(all[1]) * 0.002, unit)
      const center = (all[0] + all[1]) / 2, half = span / 2 + span * SPARK_RANGE_PAD
      return { low: center - half, high: center + half }
    }
    // 右侧刻度: 档位按区间量级生成 1/2/2.5/5 序列, 但不细过该证券的报价单位;
    // 固定档位表(0.02 起)在 0.0000x 量级上取不出两个点, 会退化成重复刻度
    const SPARK_TICK_STEPS = [0.1, 0.2, 0.25, 0.5, 1, 2, 5]
    // 标签位数由步长本身的小数位决定(2.5 档比 1/2/5 档多一位), 上限跟市场上的最高精度对齐
    const SPARK_TICK_DECIMALS_MAX = 12
    const decimalsOf = step => {
      for (let digits = 0; digits <= SPARK_TICK_DECIMALS_MAX; digits += 1) {
        const scaled = step * 10 ** digits
        if (Math.abs(scaled - Math.round(scaled)) < 1e-6) return digits
      }
      return SPARK_TICK_DECIMALS_MAX
    }
    function sparkTicksOf({ low, high, max = 4, scale = 2 }) {
      if (!Number.isFinite(low) || !Number.isFinite(high) || high <= low) return []
      const unit = 10 ** -scale
      const collect = step => {
        const digits = decimalsOf(step), out = []
        // 减一点再取整, 免得 30.1/0.1 的浮点误差把 30.1 自己漏掉
        for (let value = Math.ceil(low / step - 1e-9) * step; value <= high + step * 1e-9 && out.length < max + 2; value += step) out.push(Number(value.toFixed(digits)))
        return [...new Set(out)]
      }
      const magnitude = 10 ** Math.floor(Math.log10(high - low))
      for (const factor of SPARK_TICK_STEPS) {
        const ticks = collect(Math.max(factor * magnitude, unit))
        if (ticks.length >= 2 && ticks.length <= max) return ticks
      }
      // 档位都不合适(区间过宽或过窄): 等分覆盖整个区间, 数量仍守 2~max
      const step = (high - low) / (max - 1), digits = decimalsOf(step)
      return [...new Set(Array.from({ length: max }, (_, index) => Number((low + step * index).toFixed(Math.max(digits, scale)))))]
    }
    // 列表悬停: 当日区间、全部标记与持仓盈亏; 缺字段给破折号, 不能把 null 当 0 显示。
    // 盈亏只在这里出现: 列表每行保持一只票一行, 想看赚亏把鼠标移上来
    function quoteTipLines({ quote, marks, scale, rolling = false }) {
      // 与列表行同一套读数口径: 价位水平按量级压缩, 差值只去尾零, 悬停卡片与行内不会一个样一个不一样
      // 与详情同一套读数口径: 空间够的卡片给足精度, 量级压缩只发生在列表行内
      const price = value => priceTextOf(value, scale)
      const pl = costPlOf(marks, quote?.last)
      // 虚拟币的 previousOpen 是滚动 24h 开盘价, 不能标成"昨收"
      const labels = rolling ? { high: '24h高', low: '24h低', open: '24h开', previous: '24h前' } : { high: '今高', low: '今低', open: '今开', previous: '昨收' }
      return [
        { text: `${labels.high} ${price(quote?.high)}　${labels.low} ${price(quote?.low)}` },
        { text: `${labels.open} ${price(quote?.open)}　${labels.previous} ${price(quote?.previousClose)}` },
        ...(marks || []).map(mark => ({ text: `${mark.kind === 'cost' ? '成本' : '卖价'} ${price(mark.price)}` })),
        // 没成本不占位; 有成本没现价(停牌/盘前)给占位符而不是 +0.00%
        ...(pl ? [{ text: `盈亏 ${plTextOf(pl)}　${plUnitOf(rolling)} ${plAmountOf(pl, scale)}`, tone: toneClass(pl.pct) }] : []),
      ]
    }
    // 盈亏里的单位随证券类型走: 股票是每股, 虚拟币是每枚
    const plUnitOf = rolling => rolling ? '每枚' : '每股'
    // K线十字线读数: 图例只报最后一根, 悬停时要能读到光标下那根的开高低收与量
    function crosshairTipLines({ candle, scale, trend, preClose, volume, series }) {
      const price = value => priceTextOf(value, scale)
      const last = finiteOr(candle?.close ?? candle?.value)
      const base = finiteOr(preClose)
      const pct = Number.isFinite(last) && Number.isFinite(base) && base ? (last - base) / base * 100 : null
      const pctText = pct == null ? '—' : `${signed(pct.toFixed(2))}%`
      const vol = volume ?? candle?.volume
      const amount = `量 ${vol == null ? '—' : formatAmount(vol, { zeroIsMissing: false })}`
      const rows = trend
        ? [`价 ${price(last)}`, pctText].concat(volume == null ? [] : [amount])
        : [`开 ${price(candle?.open)}　高 ${price(candle?.high)}`, `低 ${price(candle?.low)}　收 ${price(candle?.close)}`, `${pctText}　${amount}`]
      // 指标线与浮层同源: 只列开着的, 成对排一行, 免得十几条把浮层撑出画布
      for (let at = 0; at < (series || []).length; at += 2) rows.push(series.slice(at, at + 2).map(([label, value]) => `${label} ${price(value)}`).join('　'))
      return rows
    }
    // 时间键归一: 日K的 time 可能是字符串或 BusinessDay, 分时是 Unix 秒, 跨形态比较前先拍平。
    // BusinessDay 必须补零成 YYYY-MM-DD, 否则与来源的日期串在 1-9 月/日上前缀相同却永不相等
    function timeKeyOf(time) {
      if (typeof time === 'number' || typeof time === 'string') return time
      if (!time?.year) return ''
      const pad = n => String(n).padStart(2, '0')
      return `${time.year}-${pad(time.month)}-${pad(time.day)}`
    }
    function crosshairTimeText(time, trend, zone) {
      if (time == null) return ''
      if (trend) return Number.isFinite(time) ? new Intl.DateTimeFormat('zh-CN', { timeZone: zone || DEFAULT_TIMEZONE, hour12: false, hour: '2-digit', minute: '2-digit' }).format(new Date(time * 1000)) : ''
      if (typeof time === 'string') return time
      if (time?.year) { const pad = n => String(n).padStart(2, '0'); return `${time.year}-${pad(time.month)}-${pad(time.day)}` }
      return ''
    }
    // 读数浮层贴光标右上, 靠边时翻到内侧: 固定在画布上, 不跟着价格轴漂
    function crosshairTipStyle({ point, width, height }) {
      return { left: Math.max(4, Math.min(point.x + 14, Math.max(4, width - 204))), top: Math.max(4, Math.min(point.y + 14, Math.max(4, height - 160))) }
    }
    // 标记价提醒: 现价从安全侧越到标记侧才触发一次, 回到安全侧还要再离开一个滞回幅度
    // 才算重新武装, 两次触发之间另有冷却——阈值附近的抖动与来回穿越都不该连续叫人
    const MARK_ALERT_HYSTERESIS = 0.005
    const MARK_ALERT_COOLDOWN_MS = 5 * 60 * 1000
    function markAlertOf({ mark, price, prev, lastFiredAt, now, cooldown = MARK_ALERT_COOLDOWN_MS, hysteresis = MARK_ALERT_HYSTERESIS }) {
      if (!mark || !Number.isFinite(price)) return { side: prev === 'hit' ? 'hit' : 'safe', fire: false }
      const up = mark.kind === 'target'
      const hit = up ? price >= mark.price : price <= mark.price
      const safe = up ? price <= mark.price * (1 - hysteresis) : price >= mark.price * (1 + hysteresis)
      // 滞回带维持上一侧: 没有它, 一个 tick 的抖动就能把标记重新武装
      const side = hit ? 'hit' : safe ? 'safe' : prev === 'hit' ? 'hit' : 'safe'
      const fire = side === 'hit' && prev !== 'hit' && (lastFiredAt == null || now - lastFiredAt >= cooldown)
      return { side, fire }
    }
    // 文案: 名称 + 现价 + 越过的是哪个标记 + 相对标记的幅度
    function markAlertText({ name, price, mark, scale }) {
      const digits = Number.isInteger(scale) ? scale : 2
      const pct = mark.price ? (price - mark.price) / mark.price * 100 : null
      const action = mark.kind === 'target' ? '达到卖价' : '跌破成本'
      return {
        title: `行情提醒 · ${name}`,
        body: `${name} 现价 ${priceTextOf(price, digits)}，${action} ${priceTextOf(mark.price, digits)}${pct == null ? '' : `（${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%）`}`,
      }
    }
    // 分发: 装了通知插件就交给它的通道——它有自己的开关与专注静默, 绕过等于无视用户设置;
    // 没装才降级为本卡闪烁 + 标题闪烁, 有通知权限再收一条系统通知
    function deliverMarkAlert({ alert, key, hub, blink, flash, notify }) {
      // 桥接只在契约版本对得上时才用: 版本不符或调用抛错都退回本地降级, 不能让提醒静默丢失。
      // 正常返回后即使一条都没发也不再走本地——那是用户自己关掉了通道, 不能绕过
      if (hub && hub.version === 1 && typeof hub.notify === 'function') {
        try {
          const result = hub.notify({ key, title: alert.title, body: alert.body })
          return { via: 'bridge', delivered: Array.isArray(result?.delivered) ? result.delivered : [] }
        } catch { /* 落到下面的本地通道 */ }
      }
      if (typeof blink === 'function') blink()
      if (typeof flash === 'function') flash()
      if (typeof notify === 'function' && notify(alert.title, alert.body, key)) return { via: 'local', delivered: ['notification'] }
      return { via: 'local', delivered: [] }
    }
    // 浏览器系统通知: 权限只在开关打开时申请(浏览器要求在用户手势里), 这里只负责发
    function sendBrowserNotification(title, body, tag) {
      try {
        if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false
        new Notification(title, { body, tag })
        return true
      } catch { return false }
    }
    function requestAlertPermission() {
      // 浏览器通知权限是前置条件, 与有没有通知插件无关: 授权后桥接那边才发得出系统通知
      try {
        if (typeof Notification !== 'undefined' && Notification.permission === 'default') Notification.requestPermission().then(() => {}, () => {})
      } catch { }
    }
    // 降级标题闪烁: 1s 交替前缀, 最长 30s, 窗口聚焦即停; 同一页面只跑一条
    const ALERT_BLINK_MS = 1000, ALERT_BLINK_MAX_MS = 30 * 1000
    let alertBlink = null
    function stopAlertBlink() {
      if (!alertBlink) return
      clearInterval(alertBlink.timer)
      clearTimeout(alertBlink.limit)
      if (alertBlink.onFocus) window.removeEventListener('focus', alertBlink.onFocus)
      document.title = document.title.replace(/^🔔 /, '')
      alertBlink = null
    }
    function startAlertBlink() {
      // 人就在页面前时闪标题没有意义, 与"窗口聚焦即停"的承诺一致
      if (alertBlink || typeof document === 'undefined' || typeof window === 'undefined' || document.hasFocus?.() === true) return
      const base = () => document.title.replace(/^🔔 /, '')
      const state = { timer: null, limit: null, onFocus: null }
      state.timer = setInterval(() => { document.title = document.title.startsWith('🔔 ') ? base() : `🔔 ${base()}` }, ALERT_BLINK_MS)
      state.limit = setTimeout(stopAlertBlink, ALERT_BLINK_MAX_MS)
      state.onFocus = () => stopAlertBlink()
      window.addEventListener('focus', state.onFocus)
      alertBlink = state
    }
    // 客户端 K线数据保鲜期, 与服务端 kline-cache 同量级: 分时是实时数据, 日K盘中会动, 周月K一天一换
    const MINUTE_MS = 60 * 1000
    const trendMinute = stamp => Math.floor(stamp / MINUTE_MS)
    // 分时拍点的横轴标签必须与来源同一时区: 东财/腾讯按北京时间, 虚拟币源按各自市场时区(币安 UTC, LBank UTC+8)
    const trendClocks = new Map()
    const trendClockOf = timeZone => {
      const zone = timeZone || DEFAULT_TIMEZONE
      if (!trendClocks.has(zone)) trendClocks.set(zone, new Intl.DateTimeFormat('zh-CN', { timeZone: zone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }))
      return trendClocks.get(zone)
    }
    const trendPricePoint = (at, close, timeZone) => ({ at: at / 1000, time: trendClockOf(timeZone).format(at), close, quotePoint: true })
    const KLINE_MAX_AGE = { '1d': 60 * MINUTE_MS, '1w': 24 * 60 * MINUTE_MS, '1M': 24 * 60 * MINUTE_MS }
    function Button({ children, onClick, primary, danger, className = '', ...props }) { return h('button', { type: 'button', className: `ssb-button${primary ? ' ssb-primary' : ''}${danger ? ' ssb-danger' : ''} ${className}`, onClick, ...props }, children) }
    function Toggle({ label, checked, onChange, disabled = false }) {
      return h('label', { className: 'ssb-switch' }, h('input', { type: 'checkbox', checked, disabled, onChange: e => onChange(e.target.checked) }), h('span', { className: 'ssb-switch__track' }, h('span', { className: 'ssb-switch__thumb' })), h('span', null, label))
    }
    // 刻度滑块: 原生 range 的拖动在浏览器里可用, 但它的外观各平台不一, 这里只借行为, 外观自绘。
    // 值以刻度为准(步进 0.1 的浮点尾巴由调用方的归一函数收掉), 显示用一位小数
    function Slider({ value, min, max, step, label, onChange, disabled = false }) {
      const shown = Number(value).toFixed(1)
      return h('span', { className: 'ssb-slider' },
        h('input', { type: 'range', min, max, step, value: shown, disabled, 'aria-label': label, onChange: e => onChange(Number(e.target.value)) }),
        h('span', { className: 'ssb-slider__value' }, shown))
    }
    // 自绘下拉: 原生 select 的菜单不进 DOM, 自动化点不到也断言不了; 换成 listbox 后「打开→选择」全链路可测
    const DROPDOWN = { itemHeight: 28, padding: 8, gap: 4, maxHeight: 240, edge: 8 }
    // 菜单定位: 下方空间不够且上方更宽裕时向上弹, 左右夹在视口内; 高度取可用方向的空间
    function dropdownPlacement(rect, viewport, count) {
      const height = Math.min(count * DROPDOWN.itemHeight + DROPDOWN.padding, DROPDOWN.maxHeight)
      const below = viewport.height - rect.bottom - DROPDOWN.gap - DROPDOWN.edge
      const above = rect.top - DROPDOWN.gap - DROPDOWN.edge
      const up = below < height && above > below
      const maxHeight = Math.max(DROPDOWN.itemHeight, Math.min(height, Math.floor(up ? above : below)))
      const left = Math.max(DROPDOWN.edge, Math.min(rect.left, viewport.width - rect.width - DROPDOWN.edge))
      return { left, top: up ? Math.max(DROPDOWN.edge, rect.top - DROPDOWN.gap - maxHeight) : rect.bottom + DROPDOWN.gap, minWidth: rect.width, maxHeight }
    }
    // 当前值不在选项里(适配器被移除/数据源被禁用)时补一个异常项:
    // 直接回退到 options[0] 会把"实际保存的是 x"显示成"未配置/第一个选项", 用户看不出配置已经失效
    function selectEntries(value, options) {
      if (options.some(option => option.value === value)) return options
      if (value === undefined || value === null || value === '') return options
      return [{ value, label: `${value}（不可用）`, unavailable: true }, ...options]
    }
    function Select({ value, options, onChange, disabled = false, label }) {
      const [open, setOpen] = React.useState(false), [active, setActive] = React.useState(0), [place, setPlace] = React.useState(null)
      const rootRef = React.useRef(null), triggerRef = React.useRef(null), menuRef = React.useRef(null), menuId = React.useId()
      const entries = selectEntries(value, options)
      const selectedAt = Math.max(0, entries.findIndex(option => option.value === value))
      const current = entries[selectedAt]
      const close = React.useCallback(() => setOpen(false), [])
      // 打开时才量坐标: 设置页有折叠区, 渲染期算出的位置会过期
      const openMenu = React.useCallback(() => {
        if (disabled || !triggerRef.current) return
        // 与悬浮窗夹取同源: 布局视口不含经典滚动条, 菜单右/下边界才不会压到滚动条下面
        const viewport = viewportOf() || { width: typeof window === 'undefined' ? 0 : window.innerWidth, height: typeof window === 'undefined' ? 0 : window.innerHeight }
        setPlace(dropdownPlacement(triggerRef.current.getBoundingClientRect(), viewport, entries.length))
        setActive(selectedAt); setOpen(true)
      }, [disabled, entries.length, selectedAt])
      React.useEffect(() => {
        if (!open) return
        const onPointer = event => { if (!rootRef.current?.contains(event.target) && !menuRef.current?.contains(event.target)) close() }
        // 收菜单只针对页面级滚动: 菜单自身 maxHeight 裁剪后的内部滚动(option
        // scrollIntoView/滚轮)会以 capture 冒到这里, 关掉自己会让点击落空
        const onMove = event => { if (!menuRef.current || event.target !== menuRef.current) close() }
        document.addEventListener('pointerdown', onPointer, true)
        window.addEventListener('scroll', onMove, true)
        window.addEventListener('resize', onMove)
        return () => { document.removeEventListener('pointerdown', onPointer, true); window.removeEventListener('scroll', onMove, true); window.removeEventListener('resize', onMove) }
      }, [open, close])
      React.useEffect(() => { if (disabled) close() }, [disabled, close])
      const choose = index => {
        const option = entries[index]
        // 异常项只用于展示当前失效值, 不是可选项
        if (!option || option.unavailable) return
        setOpen(false); triggerRef.current?.focus()
        if (option.value !== value) onChange(option.value)
      }
      const onKeyDown = event => {
        if (disabled) return
        if (!open) {
          if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); openMenu() }
          return
        }
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return }
        if (event.key === 'Tab') { close(); return }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setActive(at => Math.max(0, Math.min(entries.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))); return }
        if (event.key === 'Home') { event.preventDefault(); setActive(0); return }
        if (event.key === 'End') { event.preventDefault(); setActive(entries.length - 1); return }
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(active) }
      }
      const optionId = index => `${menuId}-opt-${index}`
      // 菜单常驻 DOM, 打开时 fixed 定位浮出。不 portal: react-dom 本体不在宿主
      // client 种子表(只有 react-dom/client); 弹窗卡 scale 动画会把动画期 fixed
      // 菜单的包含块劫持为卡片——已把 pop 动画从卡片移除, 从根上消除该窗口期
      const menu = h('div', {
        role: 'listbox', id: menuId, hidden: !open, className: 'ssb-select-menu', 'aria-label': label,
        ref: menuRef,
        style: place ? { left: place.left, top: place.top, minWidth: place.minWidth, maxHeight: place.maxHeight } : undefined,
      }, ...entries.map((option, index) => h('div', {
        key: option.value, id: optionId(index), role: 'option', 'aria-selected': option.value === value, 'aria-disabled': option.unavailable ? 'true' : undefined,
        className: `ssb-select-option${index === active ? ' ssb-select-option-active' : ''}${option.unavailable ? ' ssb-select-option-unavailable' : ''}`,
        onPointerDown: event => event.preventDefault(),
        onClick: () => choose(index),
        onPointerEnter: () => setActive(index),
      }, option.label)))
      return h('div', { className: 'ssb-select', ref: rootRef },
        h('button', {
          type: 'button', ref: triggerRef, className: 'ssb-select-trigger', role: 'combobox', disabled, 'aria-label': label,
          'aria-haspopup': 'listbox', 'aria-expanded': open, 'aria-controls': menuId, 'aria-activedescendant': open ? optionId(active) : undefined,
          onClick: () => (open ? close() : openMenu()), onKeyDown,
        }, h('span', { className: `ssb-select-value${current?.unavailable ? ' ssb-select-value-invalid' : ''}` }, current?.label ?? ''), h('span', { className: 'ssb-select-caret', 'aria-hidden': 'true' })),
        menu)
    }
    function QuoteStatus({ entry, short = false }) {
      const quote = entry?.quote
      const detail = (quote ? `${quote.providerInstanceId} · ${quote.delayKind === 'unknown' ? '延迟未知' : delayText(quote)}` : '等待报价') + (entry?.lastError?.message ? ` · ${entry.lastError.message}` : '')
      // short: 列表行只给状态点, 语义与原因收进 title, 文字列让位给数据
      if (short) {
        const health = entry?.health || 'ok'
        const tone = health === 'ok' ? '' : health === 'unconfigured' ? ' ssb-dot-idle' : health === 'error' ? ' ssb-dot-danger' : ' ssb-dot-warn'
        const label = ({ limited: '额度受限', error: '请求失败', 'no-data': '暂无报价', unconfigured: '未配置来源' })[health] || health
        return h('span', { className: `ssb-dot ssb-col-status${tone}`, role: 'img', 'aria-label': health === 'ok' ? `${detail}，正常` : `${label}，${detail}`, title: health === 'ok' ? detail : `${label} · ${detail}` })
      }
      // 详情页只给来源名: 延迟与获取时间已在事实表里逐行列出, 这里重复会把抽屉头部撑长
      return h('span', { className: 'ssb-muted ssb-source', title: detail }, entry?.health && entry.health !== 'ok' ? `${({ limited: '额度受限', error: '请求失败', 'no-data': '暂无报价', unconfigured: '未配置来源' })[entry.health] || entry.health} · ` : '', quote ? quote.providerInstanceId : '等待报价')
    }
    // 拖拽落位: 返回新的完整顺序; 非本 tab 成员按原槽位回填, 保证提交的是全量 order
    function dragOrder(sequence, order, from, over, after) {
      const visible = sequence.filter(id => id !== from)
      const at = visible.indexOf(over)
      if (at < 0) return null
      visible.splice(at + (after ? 1 : 0), 0, from)
      const merged = []
      let index = 0
      for (const id of order) merged.push(sequence.includes(id) ? visible[index++] : id)
      return merged
    }
    const pinnedFirst = (items, a, b) => Number(!!items[b]?.pinned) - Number(!!items[a]?.pinned)
    function Watchlist({ runtime, state }) {
      const { data, view, busy } = state, control = data.control, w = control.watchlist
      const sortedOrder = [...w.order].sort((a, b) => {
        const pinned = pinnedFirst(w.items, a, b)
        if (pinned || view.sort === 'manual') return pinned
        const qa = data.quotes[a]?.quote, qb = data.quotes[b]?.quote
        const aa = qa?.changePct == null ? null : Number(qa.changePct), bb = qb?.changePct == null ? null : Number(qb.changePct)
        if (aa === null || bb === null) return aa === bb ? 0 : aa === null ? 1 : -1
        return view.sort === 'asc' ? aa - bb : bb - aa
      })
      const order = view.keyboardNavigating && view.frozenOrder ? [...view.frozenOrder.filter(id => w.items[id]), ...sortedOrder.filter(id => !view.frozenOrder.includes(id))] : sortedOrder
      // 草稿清理由 updateView 在 detailId 变更处统一处理, 这里再清一遍会把键盘导航到同一只时输了一半的内容抹掉
      function open(id) { runtime.updateView({ detailId: id, selectedId: id, overlay: 'detail', focusId: id, keyboardNavigating: false }) }
      // 概览横幅: 仅异常态显示(健康态运维摘要收进「更多」菜单), Leek-Fund 模式=主页纯列表
      // 概览横幅直指用户请求: 后台探测的失败不是用户动作, 不在横幅上报
      // 判定看的是最近一次用户请求, 不是"曾经失败过": 失败记录在日志里能留很久, 用户已读之后不该再弹
      const lastFailure = s => (s.recentRequests || []).find(r => !r.probe)
      const unhealthy = (state.data.providerStatus || []).filter(s => { const log = lastFailure(s); return log && log.status !== 'ok' && (view.sourceNotice || {})[s.id] !== log.at })
      // 原因照抄适配器的话: 「需要人机验证，打开某站完成验证」比「最近请求失败」更能告诉用户下一步做什么
      const reason = unhealthy.map(s => ({ id: s.id, why: lastFailure(s)?.status === 'CHALLENGE' ? lastFailure(s)?.message || '需要人机验证' : null })).find(r => r.why)
      const providers = state.data.control.providers || []
      const sourcesBanner = unhealthy.length || providers.some(p => !p.enabled) ? h('div', { className: 'ssb-banner' }, reason ? `${reason.id} ${reason.why}` : `${providers.filter(p => p.enabled).length}/${providers.length} 个数据源启用${unhealthy.length ? `，${unhealthy.map(s => s.id).join('、')} 最近请求失败` : ''}`, h(Button, { onClick: () => runtime.updateView({ view: 'list', overlay: 'settings' }) }, '查看'), unhealthy.length ? h(Button, { onClick: () => { for (const s of unhealthy) runtime.dismissSourceFailure(s.id, lastFailure(s).at) } }, '已读') : null) : null
      // 分组 tab: 全部 → 各标签(首现序) → 未分组; 一只票可同时属于多个标签, 于是在多个 tab 可见
      const tabs = tagTabs(w.order, w.items)
      const active = resolveTab(tabs, view.activeTab)
      const inTab = new Set(active.ids)
      // tab 顺序取排序后的全量序, 置顶票因此在每个 tab 里都排最前
      const tabOrder = order.filter(id => inTab.has(id))
      // 组合概览按当前 tab 成员算(不占独立横幅带)。不做涨跌额求和: 各市场币种不同, 相加没有意义
      const stats = active.ids.reduce((acc, id) => { const pct = Number(data.quotes[id]?.quote?.changePct); if (Number.isNaN(pct)) return acc; acc.up += pct > 0; acc.down += pct < 0; return acc }, { up: 0, down: 0 })
      // 账户层汇总按当前 tab 的成员算: 币种由条目自带, 跨币种不合并, 各自成一个账户
      const heldRows = positionRowsOf({ order: active.ids, items: w.items }, data.quotes)
      // 按 id 建索引: 下面按 ids 顺序回查, 逐个 find 是 O(n²)
      const rowById = new Map(heldRows.map(row => [row.id, row]))
      const heldSummary = summarizePositionsClient(heldRows).byCurrency
      const heldCurrencies = Object.entries(heldSummary).filter(([, s]) => s.counted > 0)
      // 多个币种时各账户分开报, 不做汇率换算: 合计一个数只会误导。
      // 各账户币种不同, 只给符号不给单位, 避免"¥100 / HK$100"混读成同一个数
      const heldText = heldCurrencies.length
        ? ` · 持仓 ${heldCurrencies.map(([, s]) => `${s.profit > 0 ? '+' : ''}${formatAmount(s.profit, { zeroIsMissing: false })}${s.profitPct == null ? '' : `（${signed(Number((s.profitPct * 100).toFixed(2)))}%）`}`).join(' / ')}`
        : ''
      // 只录了成本没录数量时仍要报盈亏: 这时按每股百分比取等权均值(原口径),
      // 因为数量缺失时求和会随只数放大, 均值是唯一不撒谎的口径
      const barePl = active.ids.reduce((acc, id) => { const row = rowById.get(id); if (!row || (Number.isFinite(row.quantity) && row.quantity > 0)) return acc; const pl = costPlOf(row.marks, row.last); if (pl?.pct == null) return acc; acc.n += 1; acc.sum += pl.pct; return acc }, { n: 0, sum: 0 })
      const bareText = barePl.n ? ` · 持仓盈亏 ${signed(Number((barePl.sum / barePl.n).toFixed(1)))}%（未录数量）` : ''
      // 缺价与没录数量是两件事: 前者要告警, 后者只是用户没填。两者都由聚合分别计数
      const missingPrice = Object.values(heldSummary).reduce((sum, s) => sum + s.missingPrice, 0)
      // 未录数量只影响 bareText 的口径, 不再单独告警: 那是用户的填写状态, 不是异常
      const missingText = `${missingPrice ? ` · ${missingPrice} 只缺价` : ''}`
      // 只数已由分组 tab 自带, 概览只留涨跌与更新时间: 一行淡色小字挂在 tab 条右侧
      const freshness = freshnessText(data.quotes)
      const metaText = `${stats.up} 涨 ${stats.down} 跌${heldText}${bareText}${missingText}${freshness ? ` · ${freshness}` : ''}`
      const isTagTab = active.key.startsWith(TAG_PREFIX)
      // 重命名草稿绑定的是标签名: 切换 tab 后残留的草稿不再渲染
      const renameDraft = isTagTab && view.tagRename?.from === active.label ? view.tagRename : null
      const tabBar = w.order.length ? h('div', { className: 'ssb-tabs', role: 'tablist', 'aria-label': '自选分组' },
        ...tabs.map(tab => h('button', { key: tab.key, type: 'button', role: 'tab', 'aria-controls': WATCHLIST_PANEL_ID, className: `ssb-tab${tab.key === active.key ? ' ssb-tab-on' : ''}`, 'aria-selected': tab.key === active.key, onClick: () => runtime.updateView({ activeTab: tab.key, tagRename: null }) }, `${tab.label} · ${tab.ids.length}`))) : null
      const tagTools = isTagTab ? h('div', { className: 'ssb-toolbar' },
        h(Button, { disabled: busy.write, onClick: () => runtime.updateView({ tagRename: { from: active.label, to: active.label, error: '' } }) }, '重命名'),
        // 解散成功后激活键失效, 显式回到全部而不是让 resolveTab 静默兜底; 失败时保留原地由顶部横幅报错
        h(Button, { disabled: busy.write, onClick: () => runtime.mutate('tagRemove', { tag: active.label }).then(() => runtime.updateView({ activeTab: ALL_TAB_KEY, tagRename: null })).catch(() => { }) }, '解散')) : null
      const sortSelect = h(Select, { value: view.sort, label: '自选排序', options: [{ value: 'manual', label: '手动顺序' }, { value: 'desc', label: '涨幅优先' }, { value: 'asc', label: '跌幅优先' }], onChange: value => runtime.updateView({ sort: value }) })
      // 列表条: 分组 tab 与概览/标签管理/排序共用一行, 节头取消后表头之上不再有空带
      const listBar = w.order.length ? h('div', { className: 'ssb-listbar' },
        tabBar,
        h('div', { className: 'ssb-listbar-tools' }, h('span', { className: 'ssb-listbar-meta' }, metaText), tagTools, sortSelect)) : null
      const renameForm = renameDraft ? h('form', { className: 'ssb-inline-form ssb-tag-rename', onSubmit: e => {
        e.preventDefault()
        const to = String(renameDraft.to || '').trim()
        if (!to) { runtime.updateView({ tagRename: { ...renameDraft, error: '标签名不能为空' } }); return }
        if ([...to].length > 12) { runtime.updateView({ tagRename: { ...renameDraft, error: '标签名最多12字' } }); return }
        // 激活键跟随新标签名, 否则重命名成功后 tab 条上找不到旧键会掉回全部; 失败保留草稿供改名重试
        runtime.mutate('tagRename', { from: renameDraft.from, to }).then(() => runtime.updateView({ tagRename: null, activeTab: `${TAG_PREFIX}${to}` })).catch(() => { })
      } },
        h('label', { className: 'ssb-inline-field' }, h('span', { className: 'ssb-field-label' }, '标签名'), h('input', { className: 'ssb-input ssb-input-group', value: renameDraft.to, maxLength: 12, onChange: e => runtime.updateView({ tagRename: { ...renameDraft, to: e.target.value, error: '' } }) })),
        h('button', { type: 'submit', className: 'ssb-button', disabled: busy.write }, '保存'),
        h(Button, { onClick: () => runtime.updateView({ tagRename: null }) }, '取消'),
        renameDraft.error ? h('small', { className: 'ssb-form-error', role: 'alert' }, renameDraft.error) : null) : null
      return h('section', { className: 'ssb-list-pane' },
        sourcesBanner,
        listBar,
        renameForm,
        !w.order.length ? h('div', { className: 'ssb-empty' }, h('p', null, '添加第一只自选，集中查看价格和来源。'), h(Button, { primary: true, onClick: () => runtime.updateView({ view: 'search' }) }, '添加自选')) :
          h('div', { className: 'ssb-table-scroll', role: 'tabpanel', id: WATCHLIST_PANEL_ID, 'aria-label': active.label, onScroll: e => runtime.setScrollTop(e.currentTarget.scrollTop), ref: node => { const saved = runtime.getScrollTop(); if (node && Math.abs(node.scrollTop - saved) > 1) node.scrollTop = saved } },
            // 表头: 让每列含义自解释; 窄容器整体隐藏(降级为行内键值对)
            h('div', { className: 'ssb-row-head', 'aria-hidden': true },
              h('span', { className: 'ssb-grip' }, ''),
              h('span', { className: 'ssb-col-name' }, '证券'),
              h('span', { className: 'ssb-cell-price' }, '现价'),
              h('span', { className: 'ssb-cell-pct' }, '涨跌幅'),
              h('span', { className: 'ssb-cell-change' }, '涨跌额'),
              h('span', { className: 'ssb-cell-open' }, '开盘'),
              h('span', { className: 'ssb-cell-range' }, '最高/最低'),
              h('span', { className: 'ssb-cell-amount' }, '成交额'),
              h('span', { className: 'ssb-cell-amplitude' }, '振幅'),
              h('span', { className: 'ssb-cell-pl' }, '持仓盈亏'),
              h('span', { className: 'ssb-col-status' }, '')),
            h('div', { className: 'ssb-rows', role: 'list' }, ...(() => {
                // 列表只渲染激活 tab 的成员: 行序取排序后的全量序, 拖拽落的仍是完整自选序。
                // 置顶是排序权重而不是独立分段, 所以 lane 只按置顶区分, 防止把置顶票拖出置顶段
                const sequence = []
                const laneOf = id => String(!!w.items[id].pinned)
                const commitOrder = (from, over, after) => {
                  // 拖拽期间别处可能移除标的或解散标签: 源不在本 tab 的渲染序里就放弃, 否则会提交重复 id
                  if (!from || !over || from === over || !w.items[from] || !w.items[over] || !sequence.includes(from)) return
                  if (laneOf(from) !== laneOf(over)) return
                  const merged = dragOrder(sequence, order, from, over, after)
                  if (!merged) return
                  // 失败错误由 action 通道落到顶部横幅, 这里只防未处理拒绝
                  runtime.mutate('reorder', { order: merged }).catch(() => {})
                }
                const rowOf = id => {
                  const item = w.items[id], entry = data.quotes[id], q = entry?.quote
                  sequence.push(id)
                  // 涨跌幅由现价与昨收现算: 服务端定点后的两个极小值相减只剩最小单位, 涨跌幅会读成 0
                  const pct = q?.last == null || q?.previousClose == null ? null : ratioPctOf(q.last, q.previousClose)
                  const direction = toneClass(pct)
                  // 列表只显示一个数: 持仓盈亏统一按成本基准算, 精度在渲染处定
                  const pl = costPlOf(item.marks, q?.last)
                  const amplitude = q?.high != null && q?.low != null && Number(q.previousClose) > 0 ? Number(((Number(q.high) - Number(q.low)) / Number(q.previousClose)) * 100).toFixed(1) : null
                  const dragging = view.dragId === id
                  const dropEdge = view.dropAt?.id === id ? view.dropAt.after ? ' ssb-drop-after' : ' ssb-drop-before' : ''
                  const canDrag = view.sort === 'manual' && !busy.write
                  return h(React.Fragment, { key: id },
                    h('div', {
                      className: `ssb-row${view.detailId === id ? ' ssb-selected' : ''}${entry?.health !== 'ok' ? ' ssb-stale' : ''}${dragging ? ' ssb-dragging' : ''}${dropEdge}${item.pinned ? ' ssb-pinned' : ''}`,
                      role: 'listitem', 'data-security-id': id, draggable: canDrag,
                      onClick: () => open(id),
                      onDragStart: e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', id); runtime.updateView({ dragId: id, dropAt: null }) },
                      onDragEnd: () => runtime.updateView({ dragId: null, dropAt: null }),
                      onDragOver: e => {
                        // 拖拽期间别处可能移除标的: 先确认两端都还在, 否则 laneOf 会读 undefined
                        if (!view.dragId || view.dragId === id || !w.items[view.dragId] || !w.items[id] || laneOf(view.dragId) !== laneOf(id)) return
                        e.preventDefault()
                        const rect = e.currentTarget.getBoundingClientRect()
                        const after = e.clientY > rect.top + rect.height / 2
                        if (view.dropAt?.id !== id || view.dropAt.after !== after) runtime.updateView({ dropAt: { id, after } })
                      },
                      onDrop: e => { e.preventDefault(); commitOrder(view.dragId, id, view.dropAt?.after === true); runtime.updateView({ dragId: null, dropAt: null }) },
                    },
                    h('div', { className: 'ssb-row-main' },
                      h('span', { className: 'ssb-grip', 'aria-hidden': true, title: canDrag ? '拖动排序' : '切回手动顺序后可拖动' }, '⠿'),
                      h('button', { className: 'ssb-stock-name', 'data-security-id': id, onClick: () => open(id), onFocus: () => { if (view.focusId !== id) runtime.updateView({ focusId: id }) }, onBlur: e => { if (!e.relatedTarget?.closest('.ssb-stock-name')) runtime.updateView({ keyboardNavigating: false, frozenOrder: null }) }, onKeyDown: e => {
                    if (e.key === 'Escape') { runtime.updateView({ frozenOrder: null, keyboardNavigating: false, view: 'list' }); return }
                    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
                      // 导航序列=实际渲染 DOM 序(tab 过滤后与全量 order 错位), focusId 取目标行 data-security-id 保持状态同步
                      e.preventDefault(); const buttons = [...e.currentTarget.closest('.ssb-rows').querySelectorAll('.ssb-stock-name')]; const at = buttons.indexOf(e.currentTarget), next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : Math.max(0, Math.min(buttons.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))
                      const target = buttons[next]; runtime.updateView({ keyboardNavigating: true, frozenOrder: order, focusId: target?.dataset.securityId }); target?.focus()
                    }
                  } }, item.alias || item.officialName, h('span', { className: 'ssb-code' }, speciesBadge(item), `${MARKET_LABEL[item.exchange] || item.exchange} ${item.code}`)),
                      h('span', { className: `ssb-cell-price ssb-price${direction}`, title: q?.last == null ? '等待报价' : `${item.currency} ${q.last}` }, priceColumnTextOf(q?.last, item.priceScale)),
                      pct == null ? h('span', { className: 'ssb-cell-pct ssb-muted' }, '—') : h('span', { className: `ssb-cell-pct ssb-pill${direction}` }, `${signed(pct.toFixed(2))}%`),
                      q?.change == null ? h('span', { className: 'ssb-cell-change ssb-muted' }, '—') : h('span', { className: `ssb-cell-change ssb-change${direction}` }, signed(changeTextOf(q.change))),
                      h('span', { className: 'ssb-cell-open' }, priceColumnTextOf(q?.open, item.priceScale)),
                      h('span', { className: 'ssb-cell-range' }, `${priceColumnTextOf(q?.high, item.priceScale)} / ${priceColumnTextOf(q?.low, item.priceScale)}`),
                      h('span', { className: 'ssb-cell-amount' }, formatAmount(q?.amount)),
                      h('span', { className: 'ssb-cell-amplitude' }, amplitude == null ? '—' : `${amplitude}%`),
                      h('span', { className: `ssb-cell-pl${toneClass(pl?.pct)}` }, pl?.pct == null ? '—' : `${signed(pl.pct.toFixed(1))}%`),
                      h(QuoteStatus, { entry, short: true })),
                    h('div', { className: 'ssb-row-sub' },
                       h('span', { className: `ssb-kv ssb-kv-change${direction}` }, '涨跌额', q?.change == null ? '—' : signed(changeTextOf(q.change))),
                      h('span', { className: 'ssb-kv' }, '开', priceColumnTextOf(q?.open, item.priceScale)),
                      h('span', { className: 'ssb-kv' }, '高', priceColumnTextOf(q?.high, item.priceScale)),
                      h('span', { className: 'ssb-kv' }, '低', priceColumnTextOf(q?.low, item.priceScale)),
                      h('span', { className: 'ssb-kv' }, '额', formatAmount(q?.amount)),
                      amplitude == null ? null : h('span', { className: 'ssb-kv' }, '振', `${amplitude}%`),
                      pl?.pct == null ? null : h('span', { className: `ssb-kv ssb-kv-pl${toneClass(pl.pct)}` }, '持仓', `${signed(pl.pct.toFixed(1))}%`))))
                }
                return tabOrder.map(rowOf)
              })())))
    }
    // ---- KlineView: lightweight-charts 图表视图(设计"client 详情重构"节十步数据流) ----
    const PERIODS = [{ key: 'trend', label: '分时' }, { key: '1d', label: '日K' }, { key: '1w', label: '周K' }, { key: '1M', label: '月K' }]
    const GUIDE_KEY = 'ssb-guides'
    const GUIDE_DEFAULT = { preClose: true, marks: true, highLow: true, ma: true, ema: false, boll: false, bbi: false, mavol: true, log: false }
    // horizontal 是横贯全图的参考位(priceLine), indicator 是跟随每根K线的序列(LineSeries)
    const GUIDE_GROUPS = [
      { title: '参考位', items: [['preClose', '昨收'], ['marks', '价格标记'], ['highLow', '区间最高/最低']] },
      { title: '指标线', items: [['ma', 'MA 均线'], ['ema', 'EMA 指数均线'], ['boll', 'BOLL 布林带'], ['bbi', 'BBI 多空'], ['mavol', '量均线 MAVOL']] },
      { title: '坐标', items: [['log', '对数价格轴']] },
    ]
    const EMA_WINDOW = 12, BOLL_WINDOW = 20, BOLL_K = 2
    const VENDOR_URL = '/plugins-vendor/dsh-stock-assistant/lightweight-charts.standalone.production.js'
    const MA_WINDOWS = [5, 10, 20, 60]
    // 量副图上的均量线: 只给短窗, 长窗在千根量柱上几乎一条直线
    const MAVOL_WINDOWS = [5, 10]
    // 用户手画的价格线: 只存当前浏览器(与宿主侧的成本/卖价标记语义不同), 每只上限与标记一致
    const PRICE_LINES_KEY = 'ssb-lines', PRICE_LINES_MAX = 12
    // 抓线容差与「点轴成线」的抖动阈值: 超过阈值的按下算拖价格轴缩放, 不落线
    const PRICE_LINE_HIT_PX = 4, AXIS_CLICK_SLOP_PX = 3
    const roundPrice = (price, scale) => { const value = finiteOr(price); return Number.isFinite(value) && value > 0 ? Number(value.toFixed(scale ?? 2)) : null }
    const nextLineId = list => `l${1 + list.reduce((max, line) => Math.max(max, Number(String(line?.id).slice(1)) || 0), 0)}`
    // 存量或外部写入可能带坏值: 非正价、重复 id、超上限一律在读侧清掉, 画到图上就是一条压在地板上的线
    function normalizeLines(list) {
      const out = []
      for (const line of Array.isArray(list) ? list : []) {
        const price = finiteOr(line?.price)
        if (!Number.isFinite(price) || price <= 0 || out.length >= PRICE_LINES_MAX) continue
        const id = typeof line.id === 'string' && line.id ? line.id : `l${out.length + 1}`
        if (out.some(entry => entry.id === id)) continue
        out.push({ id, price })
      }
      return out
    }
    const linesOf = (map, securityId) => normalizeLines(map?.[securityId])
    // 加线只留最新: 到上限时挤掉最早那条, 而不是静默拒绝
    const addLine = (list, price, scale) => {
      const value = roundPrice(price, scale), base = normalizeLines(list)
      return value == null ? base : [...base, { id: nextLineId(base), price: value }].slice(-PRICE_LINES_MAX)
    }
    const moveLine = (list, id, price, scale) => {
      const value = roundPrice(price, scale)
      return value == null ? normalizeLines(list) : normalizeLines(list).map(line => line.id === id ? { ...line, price: value } : line)
    }
    const removeLine = (list, id) => normalizeLines(list).filter(line => line.id !== id)
    // 命中只看纵向距离: 价格线横贯全图, 点在线的左右两侧都该抓到最近的那条
    function lineAt(list, { y, priceToCoordinate, tolerance = PRICE_LINE_HIT_PX }) {
      let hit = null, best = Infinity
      for (const line of normalizeLines(list)) {
        const coordinate = priceToCoordinate(line.price)
        if (!Number.isFinite(coordinate)) continue
        const distance = Math.abs(coordinate - y)
        if (distance <= tolerance && distance < best) { hit = line; best = distance }
      }
      return hit
    }
    // 价格轴命中区按图面宽度切: 轴宽随价位文字宽度变化, 每次现取
    const onPriceAxis = (x, { paneWidth, axisWidth }) => axisWidth > 0 && x >= paneWidth && x <= paneWidth + axisWidth
    const priceScaleMode = (LWC, log) => log ? LWC.PriceScaleMode.Logarithmic : LWC.PriceScaleMode.Normal
    // 区间高低点只在可视窗口里找: 缩放/平移后主流工具报的是「当前看到的这段」的高低, 不是全历史
    function rangeExtremes(candles, from, to) {
      if (!Array.isArray(candles) || !candles.length) return null
      const last = candles.length - 1
      const start = Math.min(Math.max(Math.floor(finiteOr(from ?? 0)), 0), last)
      const end = Math.min(Math.max(Math.ceil(finiteOr(to ?? last)), start), last)
      let high = null, low = null
      for (let index = start; index <= end; index++) {
        const highValue = finiteOr(candles[index]?.high), lowValue = finiteOr(candles[index]?.low)
        if (Number.isFinite(highValue) && (!high || highValue > high.price)) high = { index, price: highValue }
        if (Number.isFinite(lowValue) && (!low || lowValue < low.price)) low = { index, price: lowValue }
      }
      return high && low ? { high, low } : null
    }
    // 指标线一律不参与价格轴自适应: BOLL 在急涨急跌段的下轨能低到个位数, 一旦让它进自适应,
    // 整段跌幅会被压成贴着 0 轴的平线(实测末价 342.60 与轴底 0.00 几乎重合)
    const overlayOptions = color => ({ color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, autoscaleInfoProvider: () => null })
    const guideLineOptions = color => ({ color, lineStyle: 2, lineWidth: 1, axisLabelVisible: true })
    // 手画价格线的指针交互: 点价格轴落线、抓住线拖动、双击删线。命中或拖动时接管指针,
    // 不让图表跟着平移。图表/序列由调用方以 getter 传入: 建图 effect 空依赖, 换形态会重建 series。
    // drag 由调用方持有并与重绘共用, 拖动中的落点才能既跟手又不被重渲染弹回。
    function createGuideInteractions({ element, chart, series, lines, save, scale, drag, applyPrice }) {
      const point = event => { const rect = element.getBoundingClientRect(); return { x: event.clientX - rect.left, y: event.clientY - rect.top } }
      const priceAt = y => { const price = series()?.coordinateToPrice(y); return Number.isFinite(price) ? price : null }
      const lineUnder = y => { const main = series(); return main ? lineAt(lines(), { y, priceToCoordinate: price => main.priceToCoordinate(price) }) : null }
      let pendingAxis = null
      const onDown = event => {
        const main = series()
        if (!main || event.button !== 0 || event.isPrimary === false) return
        const { x, y } = point(event)
        // 价格轴宽度取「元素宽 - 图面宽」: IPriceScaleApi.width() 在右轴上报 0, 拿它切命中区会永远点不中
        const paneWidth = chart.paneSize().width
        if (onPriceAxis(x, { paneWidth, axisWidth: element.clientWidth - paneWidth })) { pendingAxis = { x, y, price: priceAt(y) }; return }
        const hit = lineUnder(y)
        if (!hit) return
        // 抓线优先于平移: 不拦住这次按下, 图表会一起动, 线就跟着图跑了
        event.stopPropagation(); event.preventDefault()
        drag.current = { id: hit.id, price: hit.price }
        try { element.setPointerCapture(event.pointerId) } catch { }
        chart.applyOptions({ handleScroll: false, handleScale: false })
        element.style.cursor = 'ns-resize'
      }
      const onMove = event => {
        if (!series()) return
        const { y } = point(event), current = drag.current
        if (current) {
          const price = priceAt(y)
          if (price == null) return
          current.price = price
          applyPrice(current.id, price)
          return
        }
        element.style.cursor = lineUnder(y) ? 'ns-resize' : ''
      }
      const endDrag = () => {
        const current = drag.current
        if (!current) return
        drag.current = null
        chart.applyOptions({ handleScroll: true, handleScale: true })
        element.style.cursor = ''
        const base = lines(), moved = moveLine(base, current.id, current.price, scale())
        // 落点没变就不写盘: 单纯点一下线不该产生一次本地写入
        if (moved.some((line, index) => line.price !== base[index]?.price)) save(moved)
      }
      const onUp = event => {
        if (pendingAxis) {
          const start = pendingAxis; pendingAxis = null
          const { x, y } = point(event)
          // 位置动了就是拖价格轴缩放, 不是点轴落线
          if (start.price != null && Math.abs(x - start.x) <= AXIS_CLICK_SLOP_PX && Math.abs(y - start.y) <= AXIS_CLICK_SLOP_PX) save(addLine(lines(), start.price, scale()))
        }
        endDrag()
      }
      const onDblClick = event => {
        const hit = lineUnder(point(event).y)
        if (!hit) return
        event.stopPropagation(); event.preventDefault()
        save(removeLine(lines(), hit.id))
      }
      const onLeave = () => { if (!drag.current) element.style.cursor = '' }
      const bindings = [['pointerdown', onDown], ['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onUp], ['dblclick', onDblClick], ['pointerleave', onLeave]]
      for (const [name, handler] of bindings) element.addEventListener(name, handler, true)
      return () => { for (const [name, handler] of bindings) element.removeEventListener(name, handler, true) }
    }
    const LWC_LOAD_TIMEOUT_MS = 10 * 1000
    // ensureLwc: 模块级 promise 单例; 超时/加载后校验失败都要移除脚本并清空单例, 下一次详情才能重建。
    // onload 本身不代表全局可用: vendor 被替换或是别的脚本时, 不能把 undefined 当成功永久缓存。
    let lwcPromise = null
    const lwcReady = () => typeof window.LightweightCharts?.createChart === 'function'
    function ensureLwc(document) {
      if (lwcPromise) return lwcPromise
      const attempt = new Promise((resolve, reject) => {
        if (lwcReady()) { resolve(window.LightweightCharts); return }
        let settled = false, timer = null, script = null
        const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value) }
        const fail = message => {
          if (settled) return
          if (script) { if (script.dataset) script.dataset.lwcState = 'error'; script.remove() }
          finish(reject, new Error(message))
        }
        const onLoad = () => {
          if (!lwcReady()) { fail('图表组件不可用'); return }
          finish(resolve, window.LightweightCharts)
        }
        const stale = document.querySelector('script[data-lwc]')
        if (stale?.dataset?.lwcState === 'error' || stale?.dataset?.lwcState === 'loaded') stale.remove()
        const existing = document.querySelector('script[data-lwc]')
        if (existing) {
          script = existing
          existing.addEventListener('load', onLoad)
          existing.addEventListener('error', () => fail('图表组件不可用'))
        } else {
          script = document.createElement('script')
          script.dataset.lwc = '1'
          script.src = VENDOR_URL
          script.onload = () => { script.dataset.lwcState = 'loaded'; onLoad() }
          script.onerror = () => fail('图表组件不可用')
          document.head.appendChild(script)
        }
        // 脚本请求悬挂时 onload/onerror 都不来: 到点移除脚本并失败, 不能把详情永久卡在加载中
        timer = setTimeout(() => fail('图表组件加载超时'), LWC_LOAD_TIMEOUT_MS)
      })
      lwcPromise = attempt.catch(error => { lwcPromise = null; throw error })
      return lwcPromise
    }
    function readChartTheme(root, colorMode) {
      const cs = getComputedStyle(root)
      const varOf = name => cs.getPropertyValue(name).trim()
      const red = varOf('--ssb-danger'), green = varOf('--ssb-ok')
      const [up, down] = colorMode === 'green-up' ? [green, red] : [red, green]
      // 背景取面板底色而不是 transparent: 容器自身没有背景, 交给 canvas 留白的话暗色主题下会露出一块白
      return { background: varOf('--ssb-bg') || 'transparent', textColor: varOf('--ssb-text-sub'), gridLine: varOf('--ssb-border'), crosshair: varOf('--ssb-text-dim'), up, down, volumeUp: up + '73', volumeDown: down + '73', MA: [varOf('--ssb-chart-ma-fast'), varOf('--ssb-chart-ma-mid'), varOf('--ssb-chart-ma-slow'), varOf('--ssb-chart-ma-long')], EMA: varOf('--ssb-chart-ema'), BOLL: [varOf('--ssb-chart-boll-mid'), varOf('--ssb-chart-boll-rail')], BBI: varOf('--ssb-chart-bbi'), MAVOL: [varOf('--ssb-chart-mavol-fast'), varOf('--ssb-chart-mavol-slow')], cost: varOf('--ssb-chart-cost'), target: varOf('--ssb-chart-target'), guide: varOf('--ssb-chart-guide'), separator: varOf('--ssb-chart-separator') }
    }
    // 以下指标都返回等长数组(前导 null), 因为 BOLL/BBI 要按索引把多条均线对齐
    function seriesMA(candles, n) {
      const out = new Array(candles.length).fill(null)
      let sum = 0
      for (let i = 0; i < candles.length; i++) {
        sum += candles[i].close
        if (i >= n) sum -= candles[i - n].close
        if (i >= n - 1) out[i] = sum / n
      }
      return out
    }
    function seriesEMA(candles, n) {
      const out = new Array(candles.length).fill(null), k = 2 / (n + 1)
      let prev = null
      for (let i = 0; i < candles.length; i++) {
        prev = prev == null ? candles[i].close : candles[i].close * k + prev * (1 - k)
        if (i >= n - 1) out[i] = prev
      }
      return out
    }
    function seriesBoll(candles, n = 20, k = 2) {
      const mid = seriesMA(candles, n), up = new Array(candles.length).fill(null), low = new Array(candles.length).fill(null)
      for (let i = n - 1; i < candles.length; i++) {
        const slice = candles.slice(i - n + 1, i + 1).map(c => c.close)
        const variance = slice.reduce((s, x) => s + (x - mid[i]) ** 2, 0) / n
        up[i] = mid[i] + k * Math.sqrt(variance)
        low[i] = mid[i] - k * Math.sqrt(variance)
      }
      return [mid, up, low]
    }
    // 量柱的唯一数据出处: 分时要按 axisTime 对齐横轴, 日K 用业务日期; 缺量的补点记 0 高柱而不是跳过,
    // 否则本地补点会在量副图上留一段缺口, 看起来像数据丢了
    function volumeBarPoints(candles, theme, axisTime) {
      return candles.map((candle, index) => ({
        time: axisTime ? axisTime(candle, index) : candle.time,
        value: finiteOr(candle.volume) || 0,
        color: finiteOr(candle.close) >= finiteOr(candle.open) ? theme.volumeUp : theme.volumeDown,
      }))
    }
    // 分时横轴: 优先来源时刻(at), 缺 at 时退回当天 UTC 零点起算。
    // base 是当天 UTC 零点, 推到非 UTC 市场会整体偏时区(美股约 11 小时), 所以这只是最后一道兜底
    function trendAxis(candles) {
      const base = Math.floor(new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`).getTime() / 1000)
      return (candle, index) => candle.at ?? base + index * 60
    }
    // 均量线: 窗口内任一根量缺失就整位留 null, 拿 0 凑均值会把停牌/补点处的量线压出一个假坑
    function seriesMAVOL(candles, n) {
      const volumes = candles.map(candle => finiteOr(candle.volume))
      return candles.map((_, i) => {
        if (i < n - 1) return null
        const window = volumes.slice(i - n + 1, i + 1)
        return window.every(Number.isFinite) ? window.reduce((sum, value) => sum + value, 0) / n : null
      })
    }
    function seriesBBI(candles) {
      const m3 = seriesMA(candles, 3), m6 = seriesMA(candles, 6), m12 = seriesMA(candles, 12), m24 = seriesMA(candles, 24)
      return candles.map((_, i) => m3[i] == null || m6[i] == null || m12[i] == null || m24[i] == null ? null : (m3[i] + m6[i] + m12[i] + m24[i]) / 4)
    }
    // 指标与蜡烛必须同代: 建图补灌时 candles 来自挂起结果而 values 来自最近渲染,
    // 中间若夹过一次更长的数据, 越界取 time 会直接抛 TypeError
    const toPoints = (candles, values) => values.map((value, i) => value == null || !candles[i] ? null : ({ time: candles[i].time, value })).filter(Boolean)
    function KlineError({ message, onRetry, guide, busyOneClick }) {
      // guide 由调用方给出动作与文案: 缺路由是一键开启, 来源不支持则是去设置换源
      return h('div', { className: 'ssb-banner ssb-error', role: 'alert' }, message, guide ? h(Button, { onClick: guide.onClick, disabled: busyOneClick }, busyOneClick ? '处理中…' : guide.label) : null, onRetry ? h(Button, { onClick: onRetry }, '重试') : null)
    }
    function KlineView({ runtime, state, item }) {
      // 分时数据不在 state 里(见 runtime.subscribeTrend): 订阅它才会在落点与换窗时重渲染
      React.useSyncExternalStore(runtime.subscribeTrend, runtime.trendRevision, runtime.trendRevision)
      const period = state.klinePeriod || '1d'
      // 连续市场的基准是滚动 24h 开盘价, 图上参考线与图例不能沿用"昨收"
      const rollingBase = !!state.data?.markets?.[item.exchange]?.continuous
      const baseLabel = rollingBase ? '24h前' : '昨收'
      // 切标的/周期的当帧 state.kline 还是上一轮的, 只有 key 对上才算这一轮的数据;
      // 否则图例会拼出上一只的涨跌并带上残缺的"最近 ()"
      const [chartError, setChartError] = React.useState(null)
      const context = dailyChartContext(state.data, item.id)
      const key = klineKeyOf(item.id, period)
      const data = period === 'trend' ? runtime.getTrend(item.id) : state.klineKey === key && state.klineContext === context ? state.kline : null
      const kline = chartError ? { ...data, ...chartError } : data || {}
      const holder = React.useRef(null), chartRef = React.useRef(null), mainRef = React.useRef(null), indicatorRef = React.useRef({}), volRef = React.useRef(null), avgRef = React.useRef(null), shippedKeyRef = React.useRef(null)
      // 数据链与建图链谁先到不确定: 图还没建好时先把结果存下来, 建完再补灌, 否则先到的数据会被丢掉
      const pendingRef = React.useRef(null)
      // 建图 effect 是空依赖的, 回调里要用当前主题与当前数据, 只能从这里现取
      const liveRef = React.useRef({})
      // 建图后补灌动作也走它, 保证用的是最新渲染的 maybeFill 而不是首帧那份
      const fillRef = React.useRef(null)
      // 上一次铺色用的主题签名, 用来跳过无关的 body style 抖动
      const paintKeyRef = React.useRef('')
      // 参考线随每次灌数据重画, 不先移除会在同一 series 上越叠越多
      const preCloseLineRef = React.useRef(null), highLineRef = React.useRef(null), lowLineRef = React.useRef(null)
      // 价格标记是可变数量的, 数量变了就得把旧的整批撤掉重建
      const markLinesRef = React.useRef([])
      // 手画价格线同上; 拖动中的落点只写这里, 不每帧重建 priceLine
      const guideLinesRef = React.useRef([]), dragLineRef = React.useRef(null)
      // 区间高低点用单点序列画圆点, 折线本身不画(线段由参考线负责)
      const extremeRef = React.useRef({ high: null, low: null })
      const extremesRef = React.useRef(null)
      const dividerRef = React.useRef(null)
      const linesRef = React.useRef([]), saveLinesRef = React.useRef(null)
      // 十字线读数: 悬停那根的读数是瞬时状态, 离开图面即清空
      const [crosshair, setCrosshair] = React.useState(null)
      // 建图失败(vendor 超时/未就绪)后点重试: 递增它让建图 effect 重跑, 否则数据重拉成功也只剩空白图座
      const [chartAttempt, setChartAttempt] = React.useState(0)
      // 建图失败属于上一只/上一周期: 切走就清错误; 期间没建出图就重新触发建图, 否则新图永远空白。
      // 首帧 key 已对齐, 不能因此多建一次图
      const chartKeyRef = React.useRef(`${item.id}|${period}`)
      React.useEffect(() => {
        const key = `${item.id}|${period}`
        if (chartKeyRef.current === key) return
        chartKeyRef.current = key
        setChartError(null)
        if (!chartRef.current) setChartAttempt(n => n + 1)
      }, [item.id, period])
      function drawMarks(series, palette, list) {
        if (!series) return
        for (const entry of markLinesRef.current) { try { series.removePriceLine(entry.line) } catch { } }
        // 建线时把种类记下来: 重涂只换颜色, 不能依赖 liveRef 与列表的索引对齐
        markLinesRef.current = (list || []).map(mark => ({
          kind: mark.kind,
          line: series.createPriceLine({
            price: mark.price,
            color: mark.kind === 'cost' ? palette.cost : palette.target,
            lineStyle: 3, lineWidth: 1, axisLabelVisible: true,
            title: mark.kind === 'cost' ? '成本' : '卖价',
          }),
        }))
      }
      // 手画价格线: 与标记线同一套重建策略(先撤后建), 拖动时用 dragLineRef 的落点代替落盘价,
      // 否则拖动期间任何一次重渲染(报价刷新)都会把线弹回旧位置
      function drawGuideLines(series, palette, list) {
        if (!series) return
        for (const entry of guideLinesRef.current) { try { series.removePriceLine(entry.line) } catch { } }
        const dragging = dragLineRef.current
        guideLinesRef.current = normalizeLines(list).map(line => ({ id: line.id, line: series.createPriceLine({ ...guideLineOptions(palette.guide), price: dragging?.id === line.id ? dragging.price : line.price }) }))
      }
      // 分隔线位置取自价格栏高度: 分栏高度由图表算(视口/面板缩放都会变), 只能每次画完同步
      function syncDivider() {
        const chart = chartRef.current, divider = dividerRef.current
        if (!chart || !divider) return
        const height = chart.paneSize(0).height
        divider.style.top = `${Math.max(height - 1, 0)}px`
      }
      // 可视区间的最高/最低: 圆点落在那一根的高/低点上, 虚线横贯到价格轴, 轴上的标签就是价位
      function drawExtremes(palette) {
        const dots = extremeRef.current, candles = liveRef.current.candles || []
        const range = liveRef.current.guides?.highLow ? chartRef.current?.timeScale().getVisibleLogicalRange() : null
        const found = range && rangeExtremes(candles, range.from, range.to)
        const axisTime = liveRef.current.period === 'trend' ? trendAxis(candles) : candle => candle.time
        drawLine(highLineRef, found ? { price: found.high.price, color: palette.textColor, lineStyle: 1, lineWidth: 1, title: '区间高' } : null)
        drawLine(lowLineRef, found ? { price: found.low.price, color: palette.textColor, lineStyle: 1, lineWidth: 1, title: '区间低' } : null)
        for (const kind of ['high', 'low']) {
          const point = found?.[kind], series = dots[kind]
          if (!series) continue
          const time = point && axisTime(candles[point.index], point.index), previous = series.data()[0]
          if (point ? timeKeyOf(previous?.time) !== timeKeyOf(time) || previous?.value !== point.price : previous) series.setData(point ? [{ time, value: point.price }] : [])
        }
      }
      extremesRef.current = () => drawExtremes(themeOf())
      function drawLine(ref, options) {
        const series = mainRef.current
        if (!series) return
        if (ref.current) { try { series.removePriceLine(ref.current) } catch { } ref.current = null }
        if (options) ref.current = series.createPriceLine(options)
      }
      // 配色取 liveRef 里的当前值: 建图与补灌都在空依赖回调里, 直接用 state 会读到首帧的旧配色
      const themeOf = () => readChartTheme(holder.current?.closest('.ssb-root') || document.documentElement, liveRef.current.colorMode)
      // 量柱着色与 MA 灌入(日/周/月)
      // 指标线只灌开着的: 关掉时喂空数组, series 留着不重建
      function applyIndicators(candles) {
        // 现取而不是用闭包: 建图与补灌都在空依赖回调里, 闭包里的 indicatorValues 永远停在首帧 null
        const values = liveRef.current.indicators
        // 数据被清空时指标线也要跟着清, 否则时间轴仍是旧数据驱动的, 会留下一截没有蜡烛的孤立折线
        if (!candles?.length || !values) { for (const list of Object.values(indicatorRef.current)) list.forEach(series => series.setData([])); return }
        for (const [key, list] of Object.entries(indicatorRef.current)) {
          list.forEach((series, index) => series.setData(guides[key] ? toPoints(candles, values[key][index]) : []))
        }
      }
      function fillCandleData(result) {
        const theme = themeOf(), candles = result.candles
        mainRef.current.setData(candles.map(c => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close })))
        volRef.current?.setData(volumeBarPoints(candles, theme))
        applyIndicators(candles)
      }
      // 分时: Area 收盘线+均价线+昨收虚线+分钟量柱
      function fillTrendData(result) {
        const theme = themeOf()
        // 横轴优先用来源时刻(at):按索引自造会让时间轴整体平移;缺 at 时退回当天 UTC 零点起算
        const axisTime = trendAxis(result.candles)
        const points = result.candles.map((c, i) => ({ time: axisTime(c, i), value: c.close }))
        mainRef.current.setData(points)
        avgRef.current.setData(result.candles.flatMap((c, i) => c.quotePoint ? [] : [{ time: axisTime(c, i), value: c.avg ?? c.close }]))
        volRef.current?.setData(volumeBarPoints(result.candles, theme, axisTime))
      }
      // 分时用 Area、K线用 Candlestick, 同一 chart 上换形态就是删旧 series 建新 series;
      // 时间轴允许 Unix 秒与业务日期混用, 所以不必重建整个实例。
      const wantTrend = period === 'trend'
      const [guides, setGuides] = usePref(GUIDE_KEY, GUIDE_DEFAULT)
      const [lineMap, setLineMap] = usePref(PRICE_LINES_KEY, {})
      const guideLines = React.useMemo(() => linesOf(lineMap, item.id), [lineMap, item.id])
      // 图例: 报价要素一行、指标值一行, 数值全部集中在这里, 图面只留曲线本身
      // 指标序列只算一次: 图例取末值、图上灌全序列, 两边共用同一份结果
      const indicatorValues = React.useMemo(() => {
        const candles = kline?.candles
        if (!candles?.length || wantTrend) return null
        return { ma: MA_WINDOWS.map(n => seriesMA(candles, n)), ema: [seriesEMA(candles, EMA_WINDOW)], boll: seriesBoll(candles, BOLL_WINDOW, BOLL_K), bbi: [seriesBBI(candles)], mavol: MAVOL_WINDOWS.map(n => seriesMAVOL(candles, n)) }
      }, [kline?.candles, wantTrend])
      // 建图与重涂都在空依赖的回调里跑, 用这份最新值替代首帧闭包
      liveRef.current = { id: item.id, candles: kline?.candles, colorMode: state.data?.control?.preferences?.colorMode, indicators: indicatorValues, period, priceScale: item.priceScale, timezone: item.timezone, preClose: kline?.preClose, guides, guideLines: guideLines }
      linesRef.current = guideLines
      saveLinesRef.current = lines => setLineMap({ [item.id]: normalizeLines(lines) })
      const legend = React.useMemo(() => {
        const candles = kline?.candles || []
        if (!candles.length) return null
        const last = candles[candles.length - 1], scale = item.priceScale ?? 2
        const price = value => value == null || value === '' || !Number.isFinite(Number(value)) ? null : priceTextOf(value, scale)
        // 日K 的 preClose 有时来源不给, 退到前一根收盘; 分时不能这么退——前一根分钟收盘会算出个假的 0.0x% 涨跌
        const base = finiteOr(kline?.preClose) || (wantTrend ? NaN : finiteOr(candles[candles.length - 2]?.close))
        const pct = Number.isFinite(base) && base && Number.isFinite(finiteOr(last.close)) ? (finiteOr(last.close) - base) / base * 100 : null
        const tone = toneClass(pct)
        const quote = wantTrend
          ? [['最新', price(last.close)], ['均价', price(last.avg ?? (last.quotePoint ? null : last.close))], [baseLabel, price(kline?.preClose)]]
          : [['开', price(last.open)], ['高', price(last.high)], ['低', price(last.low)], ['收', price(last.close)]]
        // 分时的 volume 是每分钟增量(实测末条远小于当日总量), 要累加; 日K 最后一根本身就是当日总量。
        // 一根有效量都没有时留 null 而不是 0, 否则图例会写出一个并不存在的"0"
        const volume = wantTrend
          ? (candles.some(candle => Number.isFinite(finiteOr(candle.volume))) ? candles.reduce((sum, candle) => sum + (finiteOr(candle.volume) || 0), 0) : null)
          : last.volume
        // 指标只列开着的, 否则图例比图还长
        const series = []
        if (indicatorValues && guides.ma) MA_WINDOWS.forEach((window, index) => series.push([`MA${window}`, indicatorValues.ma[index].at(-1), ` ssb-ma-${index}`]))
        if (indicatorValues && guides.ema) series.push([`EMA${EMA_WINDOW}`, indicatorValues.ema[0].at(-1), ' ssb-ema'])
        if (indicatorValues && guides.boll) ['BOLL', 'BOLL上', 'BOLL下'].forEach((name, index) => series.push([name, indicatorValues.boll[index].at(-1), ` ssb-boll-${index}`]))
        if (indicatorValues && guides.bbi) series.push(['BBI', indicatorValues.bbi[0].at(-1), ' ssb-bbi'])
        if (indicatorValues && guides.mavol) MAVOL_WINDOWS.forEach((window, index) => series.push([`MAVOL${window}`, indicatorValues.mavol[index].at(-1), ` ssb-mavol-${index}`]))
        return {
          quote: [...quote, ['涨跌', pct == null ? null : `${signed(pct.toFixed(2))}%`, tone], ['量', formatAmount(volume, { zeroIsMissing: false })]],
          series: series.filter(([, value]) => value != null && Number.isFinite(Number(value))),
        }
      }, [kline?.candles, kline?.preClose, wantTrend, item.priceScale, guides])
      const marks = item.marks || []
      const costBase = costBaseOf(marks)
      // 手画价格线的写入口: 图表上的点轴/拖动/双击与菜单里的按钮共用这一个
      const addGuideLine = price => saveLinesRef.current(addLine(guideLines, price, item.priceScale))
      const dropGuideLine = id => saveLinesRef.current(removeLine(guideLines, id))
      // 盈亏一律以最后一根收盘为准, 跟图例里的成分保持一致
      const lastClose = kline?.candles?.length ? finiteOr(kline.candles[kline.candles.length - 1].close) : null
      const costPct = costBase != null && Number.isFinite(lastClose) ? (lastClose - costBase) / costBase * 100 : null
      // 把一套主题色铺满整张图: 背景/网格/两轴边框/主序列/成交量/指标线/参考线。
      // 首灌与换主题共用同一份, 免得两处漏项(分时面积序列的键名与蜡烛不同)
      function repaintChart(t) {
        const chart = chartRef.current
        if (!chart) return
        // body 的 style 会因为字体、滚动条之类无关变动抖动, 签名没变就不必整图重涂
        const signature = themeSignature(t)
        if (paintKeyRef.current === signature) return
        paintKeyRef.current = signature
        chart.applyOptions({
          layout: { background: { color: t.background }, textColor: t.textColor },
          grid: { vertLines: { color: t.gridLine }, horzLines: { color: t.gridLine } },
          timeScale: { borderColor: t.gridLine },
          rightPriceScale: { borderColor: t.gridLine },
        })
        // 面积序列用 lineColor/topColor/bottomColor, 蜡烛用 up/down 那一组, 键名互不相通
        mainRef.current?.applyOptions(seriesPaintPlan(t, !!avgRef.current))
        // 成交量序列不认系列级配色, 只认每根柱子自带的 color, 所以必须按当前蜡烛重灌一次
        const candles = liveRef.current.candles
        if (candles?.length) volRef.current?.setData(volumeBarPoints(candles, t, liveRef.current.period === 'trend' ? trendAxis(candles) : null))
        avgRef.current?.applyOptions({ color: t.MA[0] })
        const palette = { ma: t.MA, ema: t.EMA, boll: t.BOLL, bbi: t.BBI, mavol: t.MAVOL }
        for (const [key, list] of Object.entries(indicatorRef.current)) list.forEach((series, index) => series.applyOptions({ color: Array.isArray(palette[key]) ? palette[key][index] : palette[key] }))
        // 参考线建好后就固定了, 只换颜色; 没有对应的线时 applyOptions 是 no-op
        preCloseLineRef.current?.applyOptions({ color: t.crosshair })
        // 标记线按建线时记下的种类换色: 与列表索引无关, 列表晚一拍也不会同色
        for (const { kind, line } of markLinesRef.current) line.applyOptions({ color: kind === 'target' ? t.target : t.cost })
        for (const { line } of guideLinesRef.current) line.applyOptions({ color: t.guide })
        highLineRef.current?.applyOptions({ color: t.textColor })
        lowLineRef.current?.applyOptions({ color: t.textColor })
      }
      // 价格刻度精度按证券下发(股票 0/2 位, 虚拟币 0~12 位): 不设时 LWC 默认两位, 小币会被画成 0.00
      const priceScale = item.priceScale ?? 2
      const priceFormat = { type: 'price', precision: priceScale, minMove: 10 ** -priceScale }
      function applyPriceFormat() {
        mainRef.current?.applyOptions({ priceFormat })
        for (const list of Object.values(indicatorRef.current)) for (const series of list) series.applyOptions({ priceFormat })
      }
      function ensureSeries(LWC) {
        const chart = chartRef.current
        if (!chart || !LWC) return
        if (wantTrend === !!avgRef.current && mainRef.current) return
        const stale = [mainRef.current, avgRef.current, volRef.current, extremeRef.current.high, extremeRef.current.low, ...Object.values(indicatorRef.current).flat()]
        for (const s of stale) if (s) chart.removeSeries(s)
        mainRef.current = avgRef.current = volRef.current = null; indicatorRef.current = {}; extremeRef.current = { high: null, low: null }
        // 旧 series 上的参考线随 series 一起销毁, 引用要清掉
        preCloseLineRef.current = highLineRef.current = lowLineRef.current = null
        markLinesRef.current = []
        guideLinesRef.current = []
        dragLineRef.current = null
        const theme = themeOf()
        // 量副图两种形态都要: 分时的分钟量原先只存在于十字线读数里, 图上没有柱
        volRef.current = chart.addSeries(LWC.HistogramSeries, { priceFormat: { type: 'volume' }, priceLineVisible: false, lastValueVisible: false }, 1)
        if (wantTrend) {
          mainRef.current = chart.addSeries(LWC.AreaSeries, { topColor: theme.up + '4d', bottomColor: theme.up + '07', lineColor: theme.up, lineWidth: 1, priceFormat }, 0)
          avgRef.current = chart.addSeries(LWC.LineSeries, { color: theme.MA[0], lineWidth: 1, priceLineVisible: false, lastValueVisible: false, priceFormat }, 0)
        } else {
          mainRef.current = chart.addSeries(LWC.CandlestickSeries, { upColor: theme.up, downColor: theme.down, wickUpColor: theme.up, wickDownColor: theme.down, borderUpColor: theme.up, borderDownColor: theme.down, priceFormat }, 0)
          const line = color => chart.addSeries(LWC.LineSeries, overlayOptions(color), 0)
          indicatorRef.current = {
            ma: MA_WINDOWS.map((n, i) => line(theme.MA[i])),
            ema: [line(theme.EMA)],
            boll: [line(theme.BOLL[0]), line(theme.BOLL[1]), line(theme.BOLL[1])],
            bbi: [line(theme.BBI)],
            // 量均线挂在量副图那一栏, 与量柱同轴
            mavol: MAVOL_WINDOWS.map((n, i) => chart.addSeries(LWC.LineSeries, overlayOptions(theme.MAVOL[i]), 1)),
          }
        }
        // 区间高低点: 只有圆点, 折线由参考线负责; 单点序列同样不进价格轴自适应
        const dot = color => chart.addSeries(LWC.LineSeries, { ...overlayOptions(color), lineVisible: false, pointMarkersVisible: true, pointMarkersRadius: 3, lastValueVisible: false }, 0)
        extremeRef.current = { high: dot(theme.textColor), low: dot(theme.textColor) }
      }
      // 数据就绪后灌入; 图表实例由 effect A 创建, series 按形态在此处切换
      function maybeFill(result, fit = true) {
        if (!result) return
        if (!chartRef.current) { pendingRef.current = result; return }
        ensureSeries(window.LightweightCharts)
        if (!mainRef.current) return
        applyPriceFormat()
        // 分时喂的是 Unix 秒, 图表默认按 UTC 渲染那一刻——港股 14:45 会被画成 06:45, 所以刻度一律按该证券
        // 所属市场的时区呈现; 日K的 time 是业务日期(字符串或 BusinessDay), 不参与时区换算, 否则会整体偏一天。
        const zone = item.timezone || DEFAULT_TIMEZONE
        const asDate = time => {
          if (typeof time === 'number') return new Date(time * 1000)
          if (typeof time === 'string') return new Date(`${time}T00:00:00Z`)
          if (time && typeof time === 'object' && time.year) return new Date(Date.UTC(time.year, time.month - 1, time.day))
          return null
        }
        const clock = time => { const d = asDate(time); return d ? new Intl.DateTimeFormat('zh-CN', { timeZone: zone, hour12: false, hour: '2-digit', minute: '2-digit' }).format(d) : '' }
        const dayStamp = (time, withYear) => {
          const d = asDate(time)
          if (!d) return ''
          const pad = n => String(n).padStart(2, '0')
          return `${withYear ? `${d.getUTCFullYear()}-` : ''}${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
        }
        // 刻度只有 年/月/日 三级: 日级写全 MM-DD, 只留一个裸日号会被读成"08月"或"24月"
        const tickMark = (time, tickMarkType) => {
          if (wantTrend) return clock(time)
          const d = asDate(time)
          if (!d) return ''
          return tickMarkType === 0 ? String(d.getUTCFullYear()) : tickMarkType === 1 ? `${d.getUTCMonth() + 1}月` : dayStamp(time, false)
        }
        chartRef.current.applyOptions({
          localization: { timeFormatter: wantTrend ? clock : time => dayStamp(time, true) },
          timeScale: { timeVisible: wantTrend, tickMarkFormatter: tickMark },
        })
        wantTrend ? fillTrendData(result) : fillCandleData(result)
        // 辅助线统一在这里画: 全部走 createPriceLine, 具体数值看上方图例, 图上只留参考位置
        const palette = themeOf()
        drawLine(preCloseLineRef, guides.preClose && result.preClose != null ? { price: result.preClose, color: palette.crosshair, lineStyle: 2, lineWidth: 1, title: baseLabel } : null)
        drawMarks(mainRef.current, palette, guides.marks ? marks : [])
        drawGuideLines(mainRef.current, palette, liveRef.current.guideLines)
        // 换周期后时间范围完全不同, 不重置视口会停在上一周期的区间上; 手动刷新保留缩放
        if (fit) {
          const scale = chartRef.current.timeScale()
          applyKlineViewport(scale, { total: result.candles.length, period })
        }
        // 区间高低按可视窗口算, 必须等视口定下来再取
        drawExtremes(palette)
        syncDivider()
      }
      // 建图 effect 是空依赖的, 它拿到的是首帧那份 maybeFill; 转发一次, 让它永远调用最新渲染的版本,
      // 否则建图那几百毫秒里切的周期/开关的辅助线/改的成本都会用旧值
      fillRef.current = maybeFill
      // effect A: 图表创建一次; 主题变更(MutationObserver)重涂; 卸载销毁。
      React.useEffect(() => {
        let dead = false, mo, onCross = null, onRange = null, detachGuide = null
        const root = holder.current?.closest('.ssb-root') || document.documentElement
        ensureLwc(document).then(LWC => {
          if (dead || !holder.current) return
          chartRef.current = LWC.createChart(holder.current, chartOptions(themeOf()))
          const chart = chartRef.current, element = holder.current
          chart.priceScale('right').applyOptions({ mode: priceScaleMode(LWC, !!liveRef.current.guides?.log) })
          detachGuide = createGuideInteractions({
            element, chart,
            series: () => mainRef.current,
            lines: () => linesRef.current,
            save: next => saveLinesRef.current(next),
            scale: () => liveRef.current.priceScale,
            drag: dragLineRef,
            applyPrice: (id, price) => guideLinesRef.current.find(entry => entry.id === id)?.line.applyOptions({ price }),
          })
          // 十字线读数: 图例只报最后一根, 悬停某根时要能读到它的开高低收
          onCross = param => {
            const main = mainRef.current, mainData = main && param?.seriesData?.get(main)
            if (!param?.time || !mainData) { setCrosshair(null); return }
            const info = liveRef.current, trend = info.period === 'trend'
            // 日K某一根的涨跌相对它的前一根收盘; 分时相对当日昨收。第一根没有前收才退回 preClose
            const candles = info.candles || []
            const at = candles.findIndex(candle => timeKeyOf(candle.time) === timeKeyOf(param.time))
            const base = trend || at <= 0 ? info.preClose : candles[at - 1]?.close
            // 量柱序列两种形态都有, 统一从它取当前柱的值; 序列还没建好才退回匹配到那根的量
            const volume = volRef.current ? param.seriesData.get(volRef.current)?.value : (at >= 0 ? candles[at]?.volume : null)
            // 辅助线读数与图上线条同源: 直接用 series 在该时间点的值, 关掉的线没有数据自然不列
            const readings = []
            if (!trend) {
              const refs = indicatorRef.current, data = param.seriesData
              const pick = (label, handle) => { const value = handle && data.get(handle)?.value; if (value != null) readings.push([label, value]) }
              if (info.guides?.ma) MA_WINDOWS.forEach((window, index) => pick(`MA${window}`, refs.ma?.[index]))
              if (info.guides?.ema) pick(`EMA${EMA_WINDOW}`, refs.ema?.[0])
              if (info.guides?.boll) ['BOLL', 'BOLL上', 'BOLL下'].forEach((label, index) => pick(label, refs.boll?.[index]))
              if (info.guides?.bbi) pick('BBI', refs.bbi?.[0])
              if (info.guides?.mavol) MAVOL_WINDOWS.forEach((window, index) => pick(`MAVOL${window}`, refs.mavol?.[index]))
            }
            setCrosshair({
              time: crosshairTimeText(param.time, trend, info.timezone),
              lines: crosshairTipLines({ candle: mainData, scale: info.priceScale, trend, preClose: base, volume, series: readings }),
              point: param.point,
            })
          }
          // 缩放/平移后区间高低点跟着换。回调很密(拖动时逐帧), 只做一次区间取极值
          onRange = () => { if (!dead) extremesRef.current?.() }
          chartRef.current.timeScale().subscribeVisibleLogicalRangeChange(onRange)
          const early = pendingRef.current
          pendingRef.current = null
          fillRef.current?.(early || runtime.getKlineResult(item.id, period))
        }).catch(error => { if (!dead) setChartError({ error: error.message, errorCode: error.code }) })
        // 宿主换主题/切涨跌配色都是给 root 加类或在 body 上打标记, 观察这里重涂。
        // 这个 effect 空依赖, 所以主题与数据都从 liveRef 现取; 主序列是蜡烛还是面积由已建序列判断,
        // 用 wantTrend 会读到首帧的值。分时面积序列的键名与蜡烛完全不同, 只按蜡烛键重涂等于没涂
        // 面板宽度/浏览器缩放下分栏高度会变, 分隔线要跟着重算
        const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => syncDivider()) : null
        if (ro && holder.current) ro.observe(holder.current)
        mo = new MutationObserver(() => repaintChart(readChartTheme(holder.current?.closest('.ssb-root') || document.documentElement, liveRef.current.colorMode)))
        mo.observe(root, { attributes: true, attributeFilter: ['class', 'style'] })
        // 明暗主题标记落在 body 上, 不在 root 的观察范围里, 单开一路才收得到切换。
        // 同色系两套主题(或第三方主题覆盖 token)切换时这个标记不变, 必须连 style 一起听
        mo.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'style'] })
        return () => {
          dead = true; mo.disconnect(); ro?.disconnect(); detachGuide?.()
          const chart = chartRef.current
          if (chart) {
            if (onCross) chart.unsubscribeCrosshairMove(onCross)
            if (onRange) chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRange)
            chart.remove()
          }
          chartRef.current = null
        }
      }, [chartAttempt])
      // 对数/线性切换只改价格轴模式, 不重建图表: 重建会丢缩放与十字线订阅
      React.useEffect(() => {
        const chart = chartRef.current, LWC = window.LightweightCharts
        if (chart && LWC) chart.priceScale('right').applyOptions({ mode: priceScaleMode(LWC, !!guides.log) })
      }, [guides.log, chartAttempt])
      // 数据时间面: 首末日期 + 共几根 + 今日有没有交易。判断只用数据本身, 不猜日历——
      // 最后一根的日期就是市场时区的今天, 说明今天开过市, 否则说明今天还没有行情。
      function klineMetaText(result, trend) {
        const candles = result?.candles || []
        if (!candles.length) return ''
        const zone = item.timezone || DEFAULT_TIMEZONE
        const dayOf = candle => {
          const time = trend ? candle.at : candle.time
          if (typeof time === 'number') return new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date(time * 1000))
          return typeof time === 'string' ? time.slice(0, 10) : ''
        }
        const first = dayOf(candles[0]), last = dayOf(candles[candles.length - 1])
        const today = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date())
        const span = trend || first === last ? `${last} · ${candles.length} 根` : `${first} ~ ${last} · ${candles.length} 根`
        const todayMark = last === today ? '今日有交易' : `今日无交易（最近 ${last.slice(5)}）`
        return `${span} · ${todayMark}`
      }
      // effect B: 只在标的/周期变化时发起加载; 灌图由下面的数据 effect 统一负责,
      // 否则手动刷新(↻)只改 state 不进图表, 出现图例已更新而蜡烛还是旧的
      // 面板暂停时详情分时也不自动取数: 恢复后 enabled 变化会让这条 effect 重跑
      const chartConsumer = useChartPolling({ enabled: true, paused: state.paused, runtime, securityId: item.id, period, context: wantTrend ? runtime.trendContext(item.id) : context, reset: state.klineReset })
      const refreshChart = (retry = false) => {
        const signal = chartConsumer.current?.signal
        if (!signal) return
        return wantTrend && retry ? runtime.retryTrend(item.id, signal) : runtime.loadKline(item.id, period, true, signal)
      }
      // 数据唯一入口: state.kline 变就重灌, 换 key 才重置视口。
      // 必须校验 key: 切周期当帧 state.kline 已被清成上一轮的空壳, 直接灌会把分时的 "09:30" 交给
      // Candlestick, vendor 对非法日期字符串是抛错而不是忽略; 空数组同样要灌, 否则换只后旧图残留。
      React.useEffect(() => {
        const shipKey = wantTrend ? key : `${key}|${context}`
        const plan = klineShipPlan(shippedKeyRef.current, shipKey, !!kline?.candles?.length)
        shippedKeyRef.current = plan.next
        maybeFill({ candles: kline?.candles || [], preClose: kline?.preClose }, plan.fit)
      }, [key, context, kline?.candles, kline?.preClose])
      // 成本/辅助线/手画价格线变化(设/改/清)不会触发数据重灌, 得自己把参考线更新掉
      React.useEffect(() => {
        if (!mainRef.current) return
        const palette = themeOf()
        drawMarks(mainRef.current, palette, guides.marks ? marks : [])
        drawGuideLines(mainRef.current, palette, guideLines)
        drawExtremes(palette)
        drawLine(preCloseLineRef, guides.preClose && kline?.preClose != null ? { price: kline.preClose, color: palette.crosshair, lineStyle: 2, lineWidth: 1, title: baseLabel } : null)
        // 开关变化不触发数据重灌, 指标线要自己补画
        if (!wantTrend) applyIndicators(kline?.candles)
      }, [item.marks, kline.candles, guides, guideLines])
      return h('div', { className: 'ssb-kline' },
        h('div', { className: 'ssb-kline-toolbar' }, h('div', { role: 'tablist', 'aria-label': 'K线周期', style: { display: 'flex', gap: '8px' } }, ...PERIODS.map(p => h(Button, { key: p.key, role: 'tab', 'aria-selected': period === p.key, primary: period === p.key, onClick: () => runtime.setKlinePeriod(p.key) }, p.label))), h(Button, { onClick: quiet(() => refreshChart()) }, '↻'),
          h('div', { className: 'ssb-more', style: { position: 'relative' } }, h(Button, { 'aria-expanded': !!state.view.guideOpen, onClick: () => runtime.updateView({ guideOpen: !state.view.guideOpen }) }, '辅助线'),
            state.view.guideOpen ? h('div', { className: 'ssb-menu', style: { position: 'absolute', left: 0, top: 'calc(100% + 4px)', background: 'var(--ssb-bg)', border: '1px solid var(--ssb-border)', borderRadius: 'var(--ssb-radius-md)', padding: '8px', display: 'flex', flexDirection: 'column', gap: '4px', zIndex: 10, minWidth: '170px', maxHeight: 'min(460px, 60vh)', overflowY: 'auto' }, role: 'menu' },
              ...GUIDE_GROUPS.flatMap(group => [h('div', { key: group.title, className: 'ssb-menu-title' }, group.title), ...group.items.map(([key, label]) => h(Toggle, { key, label: key === 'preClose' ? baseLabel : label, checked: !!guides[key], onChange: () => setGuides({ [key]: !guides[key] }) }))]),
              h('div', { key: 'price-lines', className: 'ssb-menu-title' }, '价格线'),
              h('div', { className: 'ssb-line-add' }, h(Button, { disabled: lastClose == null, onClick: () => addGuideLine(lastClose) }, lastClose == null ? '在当前价加线' : `在 ${priceTextOf(lastClose, item.priceScale)} 加线`)),
              guideLines.length ? h('div', { className: 'ssb-line-list' }, ...guideLines.map(line => h('div', { key: line.id, className: 'ssb-line-row' },
                h('span', { className: 'ssb-line-price' }, priceTextOf(line.price, item.priceScale)),
                h(Button, { className: 'ssb-line-del', 'aria-label': `删除价格线 ${priceTextOf(line.price, item.priceScale)}`, onClick: () => dropGuideLine(line.id) }, '×')))) : null,
              guideLines.length ? h('div', { className: 'ssb-line-add' }, h(Button, { className: 'ssb-line-clear', onClick: () => saveLinesRef.current([]) }, '全部清除')) : null,
              h('div', { className: 'ssb-menu-hint' }, '点右侧价格轴加线，拖动线移动，双击线删除')) : null),
          h('span', { className: 'ssb-kline-meta' }, `${offlinePrefix(kline.offline)}${klineMetaText(kline, wantTrend)}`)),
        legend ? h('div', { className: 'ssb-kline-legend' },
          // 成本与卖价都是报价要素, 跟开高低收放同一行; 放在指标行会被挤到第三行去
          h('div', { className: 'ssb-legend-row' }, ...legend.quote.map(([label, value, tone]) => h('span', { key: label, className: `ssb-legend-item${tone || ''}` }, h('span', { className: 'ssb-legend-label' }, label), value == null ? '—' : value)),
            costBase == null ? null : h('span', { className: 'ssb-legend-item ssb-legend-cost' }, h('span', { className: 'ssb-legend-label' }, marks.filter(m => m.kind === 'cost').length > 1 ? '成本(最低)' : '成本'), priceTextOf(costBase, item.priceScale), costPct == null ? null : h('span', { className: `ssb-legend-pct${toneClass(costPct)}` }, `${signed(costPct.toFixed(2))}%`)),
            // 目标位只在图例里出现一次: 线在价格轴上, 具体数值看这里
            ...marks.filter(mark => mark.kind === 'target').map(mark => {
              const pct = markPct(mark, lastClose, costBase)
              return h('span', { key: mark.id, className: 'ssb-legend-item ssb-legend-target' }, h('span', { className: 'ssb-legend-label' }, '卖价'), priceTextOf(mark.price, item.priceScale), pct == null ? null : h('span', { className: `ssb-legend-pct${toneClass(pct)}` }, `${signed(pct.toFixed(2))}%`))
            })),
          legend.series.length ? h('div', { className: 'ssb-legend-row' },
            ...legend.series.map(([label, value, tone]) => h('span', { key: label, className: `ssb-legend-item${tone || ''}` }, h('span', { className: 'ssb-legend-label' }, label), priceTextOf(value, item.priceScale ?? 2)))) : null) : null,
        kline.loading ? h('div', { className: 'ssb-kline-skeleton', role: 'status' }, '加载K线…') : null,
        kline.error ? h(KlineError, { message: kline.error, busyOneClick: !!state.busy.configuration, onRetry: () => { setChartError(null); if (!chartRef.current) setChartAttempt(n => n + 1); quiet(() => refreshChart(true))() }, guide: kline.errorCode === 'NO_ROUTE' ? { label: '一键开启', onClick: () => quiet(async () => { const signal = chartConsumer.current?.signal; await runtime.oneClickKline(); if (signal && !signal.aborted) await runtime.loadKline(item.id, period, true, signal) })() } : kline.errorCode === 'UNSUPPORTED_CAPABILITY' ? { label: '去设置换源', onClick: () => runtime.updateView({ view: 'list', overlay: 'settings' }) } : null }) : null,
        !kline.loading && !kline.error && kline.candles && !kline.candles.length ? h('div', { className: 'ssb-empty' }, h('p', null, '暂无K线数据（停牌或已退市）')) : null,
        state.data.vendorAvailable === false ? h('div', { className: 'ssb-banner' }, '图表组件不可用，已降级为数字详情。') : null,
        // 出错时隐藏画布: 图表实例挂在同一个 DOM 节点上, 卸载会丢实例, 只做可见性切换
        h('div', { className: 'ssb-kline-chart', style: kline.error && (period !== 'trend' || chartError || !kline.candles?.length) ? { display: 'none' } : undefined },
          h('div', { ref: holder, className: 'ssb-kline-holder' }),
          h('div', { ref: dividerRef, className: 'ssb-pane-divider' }),
          crosshair ? h('div', { className: 'ssb-kline-tip', style: crosshairTipStyle({ point: crosshair.point, width: holder.current?.clientWidth || 0, height: holder.current?.clientHeight || 340 }) },
            h('div', { className: 'ssb-kline-tip-time' }, crosshair.time),
            ...crosshair.lines.map((line, index) => h('div', { key: index }, line))) : null))
    }
    // 浮层原语: 遮罩+Esc/遮罩关闭+焦点移入/困住/还原+背景滚动锁定。
    // 详情抽屉与叠在其上的确认层同时挂载: 确认期间详情(含 K 线实例)不得卸载重建,
    // 否则取消后图表回到默认缩放、滚动位置归零。设置模态三者互斥,单独一路。
    function Overlay({ runtime, state, layout }) {
      const { view } = state
      const drawerRef = React.useRef(null)
      const confirmRef = React.useRef(null)
      const settingsRef = React.useRef(null)
      const restoreRef = React.useRef(null)
      const confirmingRemove = view.overlay === 'confirmRemove'
      const settingsOpen = view.overlay === 'settings'
      // 确认层是详情之上的临时层: 关闭只退回详情, 不能连详情一起关掉
      const close = () => runtime.updateView({ overlay: confirmingRemove ? 'detail' : null })
      // 详情↔确认不重挂组件, 键盘监听若捕获首次渲染的 close, Esc 会把详情一起关掉: 每轮渲染刷新引用
      const closeRef = React.useRef(close)
      closeRef.current = close
      // 当前接收焦点的容器随浮层内容切换(确认层压住抽屉时焦点归确认层)
      const cardOf = () => confirmingRemove ? confirmRef.current : settingsOpen ? settingsRef.current : drawerRef.current
      const cardOfRef = React.useRef(cardOf)
      cardOfRef.current = cardOf
      React.useEffect(() => {
        restoreRef.current = document.activeElement
        document.body.style.overflow = 'hidden'
        return () => {
          document.body.style.overflow = ''
          restoreRef.current?.focus?.({ preventScroll: true })
        }
      }, [])
      // 焦点随内容迁移: 只在挂载时落焦, 层切换后焦点会留在被点掉的按钮或 BODY 上, aria-modal 的困住随之失效
      React.useEffect(() => {
        const card = cardOfRef.current()
        if (!card) return
        const target = confirmingRemove ? card.querySelector('.ssb-confirm-actions button') : card
        target?.focus({ preventScroll: true })
      }, [view.overlay])
      React.useEffect(() => {
        const onKey = e => {
          if (e.key === 'Escape') { closeRef.current(); return }
          const card = cardOfRef.current()
          if (e.key !== 'Tab' || !card) return
          // 焦点困住: Tab 循环限制在当前浮层内
          const focusables = [...card.querySelectorAll('button, input, select, a[href], [tabindex]:not([tabindex="-1"])')].filter(n => !n.disabled && n.offsetParent !== null)
          if (!focusables.length) return
          const first = focusables[0], last = focusables[focusables.length - 1]
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [])
      // 遮罩点击: 仅抽屉(detail)穿透——命中下层自选行则切换详情保持开启; 其余(设置/确认)关闭或退回详情
      const onMaskClick = e => {
        if (e.target !== e.currentTarget) return
        const hit = isDetailOverlay(view.overlay) ? document.elementsFromPoint(e.clientX, e.clientY).find(n => n.classList?.contains('ssb-stock-name')) : null
        if (hit?.dataset.securityId) runtime.updateView({ detailId: hit.dataset.securityId, selectedId: hit.dataset.securityId })
        else close()
      }
      const drawer = h('aside', { ref: drawerRef, tabIndex: -1, className: 'ssb-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': '证券详情', 'aria-hidden': confirmingRemove || undefined },
        h('div', { className: 'ssb-drawer-head' }, h(Button, { onClick: close, 'aria-label': '关闭' }, '×')), h(Detail, { runtime, state }))
      const confirm = h('div', { className: 'ssb-confirm-scrim', onClick: (e) => { if (e.target === e.currentTarget) close() } },
        h('div', { ref: confirmRef, tabIndex: -1, className: 'ssb-modal-card ssb-confirm-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': '确认移出自选' },
          h('div', { className: 'ssb-drawer-head' }, h(Button, { onClick: close, 'aria-label': '关闭' }, '×')),
          h(ConfirmRemoveDialog, { runtime, state })))
      const settings = h('div', { ref: settingsRef, tabIndex: -1, className: 'ssb-modal-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': '设置' },
        h('div', { className: 'ssb-drawer-head' }, h(Button, { onClick: close, 'aria-label': '关闭' }, '×')),
        h(SettingsView, { runtime, state, layout }))
      return h('div', { className: `ssb-overlay ${isDetailOverlay(view.overlay) ? 'ssb-overlay-drawer' : 'ssb-overlay-modal'}`, onClick: onMaskClick, role: 'presentation' },
        isDetailOverlay(view.overlay) ? drawer : null,
        confirmingRemove ? confirm : null,
        settingsOpen ? settings : null)
    }
    function Detail({ runtime, state }) {
      const { data, view } = state
      // 详情解析链: 自选优先, browsePeek 兜底(市场浏览点进来的临时详情, 无需先加自选)
      const item = data?.control?.watchlist?.items?.[view.detailId] || view.browsePeek?.[view.detailId]
      // 空态判断必须先于任何 item 解引用: 详情打开期间标的被另一页面移除时会直接白屏
      if (!item) return h('aside', { className: 'ssb-detail ssb-empty' }, h('p', null, '选择一只证券查看基础行情。'))
      // 邻移: 自选详情在抽屉内直接切上下只(对比场景免关-点-开三步); order 为当前排序视图
      const order = data?.control?.watchlist?.order || []
      const at = order.indexOf(item.id)
      const neighbor = dir => order[(at + dir + order.length) % order.length]
      const openNeighbor = id => runtime.openDetail(id)
      const inWatchlist = !!data?.control?.watchlist?.items?.[view.detailId]
      // peek 报价不来自常驻快照, 由打开详情时的 /refresh 响应私有保存
      const entry = data?.quotes?.[item.id] || state.peekQuotes?.[item.id], q = entry?.quote
      // 与列表同一口径: 涨跌幅按现价与昨收的比值现算, 不拿定点后的两个极小值相减
      const pct = q?.last == null || q?.previousClose == null ? null : ratioPctOf(q.last, q.previousClose)
      const direction = toneClass(pct)
      const marketLabel = MARKET_LABEL[item.exchange] || item.exchange
      // 币种唯一来源是自选条目 currency(watchlist 写入时由 MARKET_META 保证), client 不设回退表
      const currency = item.currency || ''
      // 连续市场没有"今开/昨收": 报价口径是滚动 24h, 界面必须按同一口径标注
      const continuous = !!data?.markets?.[item.exchange]?.continuous
      const rolling = continuous || q?.previousCloseKind === 'rolling24h'
      const quoteLabels = rolling ? { open: '24h开', high: '24h高', low: '24h低', previous: '24h前' } : { open: '今开', high: '最高', low: '最低', previous: '昨收' }
      const sessionText = continuous ? '7×24 连续' : ({ trading: '交易中', closed: '休市', break: '午间休市', auction: '集合竞价', preopen: '开市前', unknown: '未知' })[q?.sessionState] || '未知'
      const fields = [[quoteLabels.open, priceTextOf(q?.open, item.priceScale)], [quoteLabels.high, priceTextOf(q?.high, item.priceScale)], [quoteLabels.low, priceTextOf(q?.low, item.priceScale)], [quoteLabels.previous, priceTextOf(q?.previousClose, item.priceScale)], ['涨跌额', q?.change == null ? null : signed(changeTextOf(q.change))], [rolling ? '成交量（基础币）' : '成交量', q?.volume == null ? null : rolling ? baseVolumeText(q.volume) : `${formatAmount(q.volume, { zeroIsMissing: false })}股`], ['成交额', formatAmount(q?.amount)], ['量比', ratioText(q?.volumeRatio)], ['换手率', percentText(q?.turnoverRate)], ['交易时段', sessionText], ['报价时间', timeText(q?.quoteAt)], ['获取时间', timeText(q?.receivedAt)], ['来源', q?.providerInstanceId], ['延迟', delayText(q)]]
      // 非自选详情: 加自选为主操作, 不显示别名/删除等自选管理
      const peekActions = inWatchlist ? null : h('div', { className: 'ssb-toolbar' }, h(Button, { primary: true, disabled: state.busy.write, onClick: quiet(() => runtime.mutate('add', { securityId: item.id })) }, '加自选'))
      // 价格标记: 每条带语义(成本/卖价), 各自算盈亏, 图上一条线
      const marks = item.marks || []
      const costBase = costBaseOf(marks)
      const lastN = Number(q?.last)
      const costPl = costPlOf(marks, q?.last)
      // 持仓数量: 空表示未录入(不构成持仓), 0 是显式清零。两者在协议上都落 null, 但输入框要区分"没填"与"清了"
      const quantity = item.quantity ?? null
      const quantityText = quantity == null ? '未录入' : `${quantity} 股`
      const quantityError = view.quantityError
      // 有数量才算得出金额: 没数量时只显示每股涨跌, 不编造总盈亏
      const positionPl = quantity != null && costPl?.amount != null ? costPl.amount * quantity : null
      const quantityForm = inWatchlist ? h('form', { className: 'ssb-inline-form', onSubmit: e => {
        e.preventDefault()
        const raw = String(view.quantityDraft ?? '').trim()
        // 空串是"没填", 不能当成清零把已有仓位抹掉
        if (!raw) { runtime.updateView({ quantityError: '请输入数量，清零请填 0' }); return }
        if (!/^\d+$/.test(raw)) { runtime.updateView({ quantityError: '数量需为非负整数' }); return }
        runtime.mutate('quantity', { securities: item.id, quantity: Number(raw) })
          .then(() => runtime.updateView({ quantityDraft: null, quantityError: '' }))
          .catch(e => runtime.updateView({ quantityError: e?.message || '数量保存失败' }))
      } },
        h('label', { className: 'ssb-inline-field' },
          h('span', { className: 'ssb-field-label' }, '持仓数量'),
          h('input', { className: 'ssb-input ssb-input-num', value: view.quantityDraft ?? '', inputMode: 'numeric', onChange: e => runtime.updateView({ quantityDraft: e.target.value, quantityError: '' }), placeholder: quantityText })),
        h('button', { type: 'submit', className: 'ssb-button ssb-primary', disabled: state.busy.write }, '保存数量'),
        quantityError ? h('small', { className: 'ssb-form-error', role: 'alert' }, quantityError) : null) : null
      // 增删都是整组替换: 协议面只有一个操作, 也不会出现半更新的中间态
      // 标记类型是成组分类切换, 用分段控件而不是两个按钮: 选中态不再靠"黑底按钮"承担
      const markKind = view.markDraft?.kind === 'target' ? 'target' : 'cost'
      const markForm = inWatchlist ? h('form', { className: 'ssb-inline-form', onSubmit: e => {
        e.preventDefault()
        const raw = String(view.markDraft?.price ?? '').trim()
        const price = Number(raw)
        if (!raw || !Number.isFinite(price) || price <= 0) { runtime.updateView({ markError: '价格需为正数' }); return }
        if (marks.length >= 12) { runtime.updateView({ markError: '最多 12 个标记' }); return }
        const kind = view.markDraft?.kind === 'target' ? 'target' : 'cost'
        if (marks.some(mark => mark.kind === kind && mark.price === price)) { runtime.updateView({ markError: '同类型不能有重复价格' }); return }
        runtime.mutate('marks', { securityId: item.id, marks: [...marks, { id: crypto.randomUUID().slice(0, 8), price, kind }] })
          .then(() => runtime.updateView({ markDraft: null, markError: '' }))
          .catch(e => runtime.updateView({ markError: e?.message || '标记保存失败' }))
      } },
        h('div', { className: 'ssb-seg', role: 'group', 'aria-label': '标记类型' },
          h('button', { type: 'button', className: `ssb-seg-opt${markKind === 'cost' ? ' ssb-seg-on' : ''}`, 'aria-pressed': markKind === 'cost', onClick: () => runtime.updateView({ markDraft: { kind: 'cost', price: view.markDraft?.price ?? '' } }) }, '成本'),
          h('button', { type: 'button', className: `ssb-seg-opt${markKind === 'target' ? ' ssb-seg-on' : ''}`, 'aria-pressed': markKind === 'target', onClick: () => runtime.updateView({ markDraft: { kind: 'target', price: view.markDraft?.price ?? '' } }) }, '卖价')),
        h('label', { className: 'ssb-inline-field' },
          h('span', { className: 'ssb-field-label' }, '价格'),
          h('input', { className: 'ssb-input ssb-input-num', value: view.markDraft?.price ?? '', inputMode: 'decimal', onChange: e => runtime.updateView({ markDraft: { kind: view.markDraft?.kind ?? 'cost', price: e.target.value }, markError: '' }), placeholder: '输入价格' })),
        h('button', { type: 'submit', className: 'ssb-button ssb-primary', disabled: state.busy.write }, '添加标记'),
        view.markError ? h('small', { className: 'ssb-form-error', role: 'alert' }, view.markError) : null) : null
      const markList = marks.length ? h('ul', { className: 'ssb-mark-list', 'aria-label': '价格标记' }, ...marks.map(mark => {
        const pct = markPct(mark, lastN, costBase)
        return h('li', { key: mark.id, className: 'ssb-mark-row' },
          h('span', { className: 'ssb-mark-kind' }, mark.kind === 'cost' ? '成本' : '卖价'),
          h('span', { className: 'ssb-number' }, priceTextOf(mark.price, item.priceScale)),
          h('span', { className: `ssb-mark-pct${toneClass(pct)}` }, pct == null ? '—' : `${signed(pct.toFixed(2))}%`),
          h(Button, { danger: true, disabled: state.busy.write, onClick: () => runtime.mutate('marks', { securityId: item.id, marks: marks.filter(other => other.id !== mark.id) }).catch(e => runtime.updateView({ markError: e?.message || '标记删除失败' })) }, '删除'))
      })) : null
      // 分组标签: 一只票可同时属于多个分组, 整组替换提交; 已有标签 pill 一键加入, 新标签走输入框
      const tags = item.tags || []
      const allTags = [...new Set(Object.values(data?.control?.watchlist?.items || {}).flatMap(other => other.tags || []))]
      // 失败就地报错: 顶部横幅在抽屉之后, 详情里点标签出错时会被盖住
      const applyTags = next => () => runtime.mutate('tags', { securityId: item.id, tags: next }).then(() => runtime.updateView({ tagError: '' })).catch(e => runtime.updateView({ tagError: e?.message || '标签更新失败' }))
      const tagForm = inWatchlist ? h('div', { className: 'ssb-tag-editor' },
        tags.length ? h('div', { className: 'ssb-tag-chips', role: 'list', 'aria-label': '当前分组标签' }, ...tags.map(tag => h('span', { key: tag, className: 'ssb-tag-chip', role: 'listitem' }, tag,
          h('button', { type: 'button', className: 'ssb-tag-x', 'aria-label': `移除标签 ${tag}`, disabled: state.busy.write, onClick: applyTags(tags.filter(other => other !== tag)) }, '×'))))
          : h('p', { className: 'ssb-form-hint' }, '还没有分组标签；不加标签的票会落在「未分组」tab。'),
        (() => {
          const addable = allTags.filter(tag => !tags.includes(tag))
          return addable.length ? h('div', { className: 'ssb-tag-pills', role: 'group', 'aria-label': '已有分组标签' }, ...addable.map(tag => h('button', { key: tag, type: 'button', className: 'ssb-tag-pill', disabled: state.busy.write || tags.length >= MAX_TAGS, onClick: applyTags([...tags, tag]) }, `+ ${tag}`))) : null
        })(),
        h('form', { className: 'ssb-inline-form', onSubmit: e => {
          e.preventDefault()
          const raw = String(view.tagDraft || '').trim()
          if (!raw) { runtime.updateView({ tagError: '标签名不能为空' }); return }
          if ([...raw].length > 12) { runtime.updateView({ tagError: '标签名最多12字' }); return }
          if (tags.includes(raw)) { runtime.updateView({ tagError: '已有同名标签' }); return }
          if (tags.length >= MAX_TAGS) { runtime.updateView({ tagError: `每只最多 ${MAX_TAGS} 个标签` }); return }
          // 只有写入成功才清草稿: 失败要留着让用户改
          runtime.mutate('tags', { securityId: item.id, tags: [...tags, raw] }).then(() => runtime.updateView({ tagDraft: '', tagError: '' })).catch(() => { })
        } },
          h('label', { className: 'ssb-inline-field' }, h('span', { className: 'ssb-field-label' }, '新标签'), h('input', { className: 'ssb-input ssb-input-group', value: view.tagDraft || '', maxLength: 12, onChange: e => runtime.updateView({ tagDraft: e.target.value, tagError: '' }) })),
          h('button', { type: 'submit', className: 'ssb-button', disabled: state.busy.write }, '添加标签'),
          view.tagError ? h('small', { className: 'ssb-form-error', role: 'alert' }, view.tagError) : null)) : null
      // 缺行情时整个成本块不显示: 只给成本价而盈亏是「—」, 等于只说一半
      // 录了数量就报仓位金额, 没录就只报每股价差: 同一个位置混着两种口径会让人误读成总盈亏
      const costBlock = costPl?.amount == null ? null : h('div', { className: `ssb-number${toneClass(costPl.pct)}` }, h('span', null, positionPl == null ? `持仓盈亏 ${signed(Number(changeTextOf(costPl.amount)))} · ${signed(Number(costPl.pct.toFixed(1)))}%` : `仓位盈亏 ${positionPl > 0 ? '+' : ''}${formatAmount(positionPl, { zeroIsMissing: false })} · ${signed(Number(costPl.pct.toFixed(1)))}%`), h('span', { className: 'ssb-muted ssb-small' }, `成本价 ${priceTextOf(costBase, item.priceScale)}`))
      // 自选设置: 低频管理动作收进区块头部, 表单按「价格标记 / 分组与别名」两栏并排,
      // 不再让四段表单各自占一列、按钮各自落一行
      const watchActions = inWatchlist ? h(React.Fragment, null,
        h('div', { className: 'ssb-forms-head' },
          h('h3', null, '自选设置'),
          h('div', { className: 'ssb-toolbar ssb-forms-actions' },
            h(Button, { disabled: state.busy.write, onClick: quiet(() => runtime.mutate('pin', { securityId: item.id, pinned: !item.pinned })) }, item.pinned ? '取消置顶' : '置顶'),
            h(Button, { danger: true, disabled: state.busy.write, onClick: () => runtime.updateView({ overlay: 'confirmRemove' }) }, '移出自选'))),
        h('div', { className: 'ssb-forms-body' },
          h('section', { className: 'ssb-form-block ssb-block-position' },
            h('h4', null, '持仓'),
            quantityForm,
            positionPl == null
              // 三种原因分开说: 用户已经录了数量却被告知"录入数量后…", 会以为数量没保存上
              ? h('p', { className: 'ssb-form-hint' }, quantity == null
                ? '录入数量后，这里按成本价与现价算出仓位盈亏。'
                : quantity === 0 ? '已清仓，没有仓位盈亏。'
                : !Number.isFinite(costBase) ? '录入成本价后才能算仓位盈亏。'
                : '该只暂无现价，暂算不出仓位盈亏。')
              : h('p', { className: 'ssb-po-summary' }, `${quantityText} · 仓位盈亏 ${positionPl > 0 ? '+' : ''}${formatAmount(positionPl, { zeroIsMissing: false })}（${plTextOf(costPl)}）`)),
          h('section', { className: 'ssb-form-block ssb-block-marks' },
            h('h4', null, '价格标记'),
            markForm,
            markList,
            h('p', { className: 'ssb-form-hint' }, '多笔成本取最低价作为成本，盈亏按它算；每条成本单独显示与现价的百分比，卖价收益也按成本算。')),
          h('section', { className: 'ssb-form-block ssb-block-tags' },
            h('h4', null, '分组标签与别名'),
            tagForm,
            h('form', { className: 'ssb-inline-form', onSubmit: e => { e.preventDefault(); quiet(() => runtime.mutate('alias', { securityId: item.id, alias: view.alias }))() } },
              h('label', { className: 'ssb-inline-field' }, h('span', { className: 'ssb-field-label' }, '别名'), h('input', { className: 'ssb-input ssb-input-alias', value: view.alias || '', maxLength: 30, onChange: e => runtime.updateView({ alias: e.target.value }), 'aria-describedby': 'ssb-alias-hint' })),
              h('button', { type: 'submit', className: 'ssb-button', disabled: state.busy.write }, '保存别名')),
            h('p', { id: 'ssb-alias-hint', className: 'ssb-form-hint' }, '别名最多 30 个字符,留空显示正式名称。')))) : null
      return h('aside', { className: 'ssb-detail' }, h('div', { className: 'ssb-section-head' }, h('h2', null, item.alias || item.officialName), inWatchlist && order.length > 1 ? h('div', { className: 'ssb-toolbar' }, h(Button, { onClick: () => openNeighbor(neighbor(-1)) }, '上一只'), h(Button, { onClick: () => openNeighbor(neighbor(1)) }, '下一只')) : null),
        h('p', { className: 'ssb-muted' }, `${item.officialName} · `, speciesBadge(item), `${marketLabel} ${item.code}${currency ? ` · ${currency}` : ''}`),
        h('div', { className: `ssb-detail-price ssb-number${direction}` }, priceTextOf(q?.last, item.priceScale), h('span', { className: 'ssb-small' }, pct == null ? '—' : `${signed(pct.toFixed(2))}%`)),
        h('div', { className: 'ssb-detail-grid' },
          h('div', { className: 'ssb-detail-main' }, h(KlineView, { runtime, state, item })),
          h('div', { className: 'ssb-detail-side' }, peekActions, h(QuoteStatus, { entry }), costBlock, h('dl', { className: 'ssb-facts' }, ...fields.map(([label, value]) => h(React.Fragment, { key: label }, h('dt', null, label), h('dd', null, value ?? '—')))))),
        watchActions ? h('div', { className: 'ssb-detail-forms' }, watchActions) : null)
    }
    // 移出自选的确认层: 破坏动作必须二次确认, 但不借用浏览器原生确认对话框(主题、层级与键盘语义都不受控)。
    // 取消退回详情而不是整层关闭: 浮层是详情之上的临时层, 关掉详情属于用户没表达的动作。
    function ConfirmRemoveDialog({ runtime, state }) {
      const { data, view } = state
      const item = data?.control?.watchlist?.items?.[view.detailId] || view.browsePeek?.[view.detailId]
      const cancel = () => runtime.updateView({ overlay: 'detail' })
      const confirm = () => {
        if (!item) { cancel(); return }
        // 写入静默进行: 失败由页面错误横幅统一接管, 确认层不承担错误展示
        quiet(() => runtime.mutate('remove', { securityId: item.id }))()
        runtime.updateView({ detailId: null, selectedId: null, overlay: null, focusId: null })
      }
      return h('div', { className: 'ssb-confirm' },
        h('p', { className: 'ssb-confirm-text' }, item ? `从自选移除「${item.alias || item.officialName}」?移出后价格标记与分组标签一并清除, 8 秒内可撤销。` : '该证券已不在自选。'),
        h('div', { className: 'ssb-confirm-actions' }, ...(item
          ? [h(Button, { onClick: cancel }, '取消'), h(Button, { danger: true, className: 'ssb-danger-solid', disabled: state.busy.write, onClick: confirm }, '移出自选')]
          : [h(Button, { onClick: cancel }, '关闭')])))
    }
    // 显示偏好(悬浮窗位置/辅助线开关)属于纯客户端状态: 存本地, 不进宿主 schema,
    // 否则每加一个开关都要重启宿主。同页广播自定义事件, 跨页走 storage 事件, 两者都回读同一份本地真源。
    const PREF_WRITE_ERROR = '浏览器本地存储不可用，显示偏好未能保存'
    let prefError = ''
    const prefErrorListeners = new Set()
    function setPrefError(message) { if (prefError === message) return; prefError = message; for (const listener of prefErrorListeners) listener(message) }
    const clearPrefError = () => setPrefError('')
    function usePrefError() {
      const [message, setMessage] = React.useState(prefError)
      React.useEffect(() => { prefErrorListeners.add(setMessage); return () => prefErrorListeners.delete(setMessage) }, [])
      return message
    }
    const readPref = (key, fallback) => { try { return { ...fallback, ...(JSON.parse(localStorage.getItem(key) || 'null') || {}) } } catch { return { ...fallback } } }
    // 写失败(隐私模式/配额满)不能广播成功事件: 各组件会回读旧值, 广播只会制造"已生效"的错觉; 由页面横幅提示
    const writePref = (key, next) => {
      try { localStorage.setItem(key, JSON.stringify(next)) } catch { setPrefError(PREF_WRITE_ERROR); return false }
      clearPrefError()
      window.dispatchEvent(new Event(`ssb:${key}`))
      return true
    }
    function subscribePref(key, target, sync) {
      const local = () => sync()
      const remote = event => { if (event?.key === key) sync() }
      target.addEventListener(`ssb:${key}`, local)
      target.addEventListener('storage', remote)
      return () => { target.removeEventListener(`ssb:${key}`, local); target.removeEventListener('storage', remote) }
    }
    function usePref(key, fallback) {
      const [value, setValue] = React.useState(() => readPref(key, fallback))
      React.useEffect(() => subscribePref(key, window, () => setValue(readPref(key, fallback))), [key])
      return [value, next => { writePref(key, { ...readPref(key, fallback), ...next }) }]
    }
    // ---- FloatingTicker: 悬浮盯盘, portal 到 body 常驻, 不随面板切换卸载 ----
    function useFloatingPolling({ runtime, open, picked, items, live, paused, floatSeconds, allQuiet, epoch, revision, retryTick, setFetched, setError, onSample }) {
      const pickedKey = [...picked].sort().join(',')
      const backoff = React.useRef({ key: '', until: 0 })
      React.useEffect(() => {
        // 面板暂停采集时浮窗同步停拍: 否则「暂停」只停列表, 浮窗仍在消耗来源额度
        if (!open || !picked.length || live === false || paused) return
        const key = JSON.stringify([epoch, revision, pickedKey])
        if (backoff.current.key !== key) backoff.current = { key, until: 0 }
        const hold = ms => { if (Number.isFinite(ms) && ms > 0) backoff.current.until = Math.max(backoff.current.until, Date.now() + ms) }
        if (Date.now() >= backoff.current.until) setError('')
        const controller = new AbortController()
        const securities = picked.map(id => ({ id, exchange: items[id].exchange, code: items[id].code }))
        const delay = floatPollDelay(floatSeconds, allQuiet)
        let pending = false
        const current = () => {
          const data = runtime.getSnapshot().data
          return !controller.signal.aborted && data?.serverEpoch === epoch && data?.routingRevision === revision
        }
        const accept = data => {
          if (!current() || data?.serverEpoch !== epoch || data.routingRevision !== revision || !data.quotes) return false
          setFetched({ epoch, revision, snapshotSeq: data.snapshotSeq, quotes: data.quotes })
          return true
        }
        const pull = async () => {
          if (document.visibilityState !== 'visible' || pending || Date.now() < backoff.current.until) return
          pending = true
          try {
            const data = await runtime.api('/refresh', 'POST', { automatic: true, expectedRoutingRevision: revision, securities }, controller.signal)
            if (accept(data)) {
              const errors = securities.map(({ id }) => data.quotes?.[id]?.lastError).filter(Boolean)
              for (const error of errors) hold(error.retryAfterMs)
              setError(errors.find(error => error.message)?.message || '')
              if (onSample) onSample(data, securities, runtime.getSnapshot().data)
            }
          } catch (error) {
            if (current() && !error.cancelled) {
              if (error.snapshot) accept(error.snapshot)
              hold(error.retryAfterMs)
              setError(error.message || '行情不可用')
            }
          } finally { pending = false }
        }
        pull()
        const timer = setInterval(pull, delay)
        return () => { controller.abort(); clearInterval(timer) }
      }, [runtime, open, pickedKey, live, paused, floatSeconds, allQuiet, epoch, revision, retryTick, onSample])
    }
    function useChartPolling({ enabled, paused = false, runtime, securityId, context, trading = false, period = 'trend', reset }) {
      const owner = React.useRef(null)
      // 组件身份与路由代次分离：校准自己推进代次时重用原请求；换标的、关窗、暂停则立即释放。
      React.useEffect(() => {
        if (!enabled || !securityId) return
        const visible = () => {
          if (document.visibilityState !== 'hidden') owner.current ??= new AbortController()
          else { owner.current?.abort(); owner.current = null }
        }
        visible()
        document.addEventListener('visibilitychange', visible)
        return () => { document.removeEventListener('visibilitychange', visible); owner.current?.abort(); owner.current = null }
      }, [enabled, runtime, securityId, period, reset])
      React.useEffect(() => {
        if (!enabled || paused || !securityId) return
        let timer, turn = 0
        const pull = async () => {
          const seq = ++turn, signal = owner.current?.signal
          clearTimeout(timer)
          if (!signal || signal.aborted) return
          if (period !== 'trend') { await runtime.loadKline(securityId, period, false, signal).catch(() => {}); return }
          const trend = await runtime.loadTrend(securityId, signal)
          if (seq !== turn || signal.aborted || !trend) return
          if (trading) timer = setTimeout(pull, runtime.trendDelay(securityId) || MINUTE_MS)
        }
        pull()
        document.addEventListener('visibilitychange', pull)
        return () => { turn++; clearTimeout(timer); document.removeEventListener('visibilitychange', pull) }
      }, [enabled, paused, runtime, securityId, period, context, trading, reset])
      return owner
    }
    // 视口夹取: 悬浮窗位置存的是绝对坐标, 浏览器窗口缩小或页面缩放后必须按当前视口收回来,
    // 否则整张卡留在可视区外, 除了清站点数据再没法点开
    const FLOAT_MARGIN = 8, FLOAT_WIDTH = 288, FLOAT_HEIGHT = 210
    // 卡片离屏幕边不足这个距离时, 缩小的球贴到那条边上, 而不是飘在屏幕中间
    const FLOAT_EDGE_SNAP = 100
    // 球的高度只用于算球顶; 实际宽高由 CSS 与内容决定, 渲染时以测得值为准
    const FLOAT_BALL_HEIGHT = 34
    // 浏览器按设备像素取整, 换算出来的缩放比会有千分位误差
    const SCALE_EPSILON = 0.01
    // 页面缩放(CSS zoom / transform)不改布局视口, 只放大视觉尺寸: 两者之比就是缩放比。
    // 基数量必须取根元素: 小球这种小数宽度上 rect/offset 的亚像素取整会把 64.5/65 读成 0.992 的缩放,
    // 拖一次就按这个假缩放漂移, 存下的坐标每次都被放大
    const visualScaleOf = element => {
      const root = typeof document === 'undefined' ? null : document.documentElement
      const source = root?.offsetWidth > 0 && (root.getBoundingClientRect?.().width || 0) > 0 ? root : element
      const layout = source?.offsetWidth, visual = source?.getBoundingClientRect?.().width
      return layout > 0 && visual > 0 ? visual / layout : 1
    }
    // 视口取布局视口: innerWidth 含经典滚动条, 而 position:fixed 的 left/top 以布局视口为准,
    // 混用会把卡片右缘压到滚动条底下。没有布局引擎的环境(SSR/静态渲染)读不到视口, 调用方据此跳过夹取
    const viewportOf = () => {
      const root = typeof document === 'undefined' ? null : document.documentElement
      const width = root?.clientWidth || (typeof window === 'undefined' ? 0 : window.innerWidth)
      const height = root?.clientHeight || (typeof window === 'undefined' ? 0 : window.innerHeight)
      return width > 0 && height > 0 ? { width, height } : null
    }
    // scale 是视觉缩放比(页面 zoom / transform): 视口与 left/top 是布局 px, 卡片实际占位是视觉 px,
    // 两者混算时缩放越大越会放行越界, 所以统一换算到视觉空间夹完再换回布局坐标
    function clampFloatPlacement({ x, y, width, height, viewport, scale = 1 }) {
      // 退化缩放比(0/NaN)会让坐标变成 Infinity/NaN 而把卡片整个弄丢
      const s = Number.isFinite(scale) && scale > 0 ? scale : 1
      const clamp = (value, span) => Math.min(Math.max(FLOAT_MARGIN * s, value), Math.max(FLOAT_MARGIN * s, span))
      const visualWidth = width * s, visualHeight = height * s
      return { x: clamp(x * s, viewport.width - visualWidth - FLOAT_MARGIN * s) / s, y: clamp(y * s, viewport.height - visualHeight - FLOAT_MARGIN * s) / s }
    }
    // 卡片尺寸与视口都要跟: 换模式/开选择器改变高度, 浏览器缩放改变视口。
    // 尺寸进 state, 视口不进——渲染时现读, state 只在 resize 后触发重渲染, 避免漏一次事件就整段用旧视口。
    // shape 改变根节点(展开/缩小是两种不同元素), 必须重挂观察器: 旧元素的引用在换态后已脱离文档。
    // 量到的形状一并记下, 让调用方能区分"这份尺寸是不是当前形状的"
    function useFloatBox(ref, enabled, shape) {
      const [box, setBox] = React.useState(() => ({ width: FLOAT_WIDTH, height: FLOAT_HEIGHT, scale: 1, shape: null }))
      const [, setViewportTick] = React.useState(0)
      React.useEffect(() => {
        if (!enabled) return
        const element = ref.current
        if (!element) return
        const measure = () => setBox(current => {
          const width = element.offsetWidth || FLOAT_WIDTH, height = element.offsetHeight || FLOAT_HEIGHT, scale = visualScaleOf(element)
          return current.shape === shape && current.width === width && current.height === height && Math.abs(current.scale - scale) < SCALE_EPSILON ? current : { width, height, scale, shape }
        })
        const onViewport = () => { measure(); setViewportTick(tick => tick + 1) }
        measure()
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
        observer?.observe(element)
        // 页面缩放不触发 resize, 只改元素视觉尺寸: 观察根元素才能在缩放后重新夹取
        observer?.observe(document.documentElement)
        window.addEventListener('resize', onViewport)
        return () => { observer?.disconnect(); window.removeEventListener('resize', onViewport) }
      }, [enabled, shape, ref])
      return box
    }
    // 缩小后的球位: anchor 是缩小那一刻按卡片贴边判出的锚点, 球心贴到对应边;
    // 没有锚点(拖过球)就按 ball.x 这个绝对球心放。ball.x 恒为球心, 宽度变化不会让球跳边
    function ballPlacement({ ball, anchor, width, viewport }) {
      if (!ball || !viewport || !Number.isFinite(width)) return null
      const center = anchor === 'left' ? FLOAT_MARGIN + width / 2
        : anchor === 'right' ? viewport.width - FLOAT_MARGIN - width / 2
          : ball.x
      if (!Number.isFinite(center)) return null
      return { x: center - width / 2, y: ball.y }
    }
    // 拖动: 按住把手移动, 松手时把落点写回偏好。把手是标题条与缩小的悬浮球,
    // 把手内的控件不发起拖动(标题条要留点击给按钮), 球本身没有控件, 整颗都能拖
    const FLOAT_DRAG_HANDLE = '.ssb-float-head, .ssb-float-ball'
    // 松手前的位移超过这个值才算拖动: 否则"按下球再松开"会被当成挪了几像素而不是点击展开
    const FLOAT_DRAG_THRESHOLD = 3
    function useFloatingDrag(onDrop) {
      const dragRef = React.useRef(null)
      // 拖动指针位移, 点击展开靠它区分"点一下"与"拖到别处"
      const movedRef = React.useRef(false)
      const clamp = (x, y, el) => {
        const viewport = viewportOf()
        return viewport ? clampFloatPlacement({ x, y, width: el?.offsetWidth || FLOAT_WIDTH, height: el?.offsetHeight || FLOAT_HEIGHT, viewport, scale: visualScaleOf(el) }) : { x, y }
      }
      return {
        movedRef,
        // 拖动进行中: 悬停卡片靠它避免拖动途中被指针移动重新叫出来
        dragging: () => dragRef.current !== null,
        onPointerDown: e => {
          const ball = !!e.target.closest('.ssb-float-ball')
          if (e.button !== 0 || !e.target.closest(FLOAT_DRAG_HANDLE) || (!ball && e.target.closest('button, input, label, .ssb-float-menu'))) return
          const box = e.currentTarget.getBoundingClientRect()
          dragRef.current = { x: e.clientX, y: e.clientY, left: box.left, top: box.top }
          movedRef.current = false
          e.currentTarget.setPointerCapture?.(e.pointerId)
        },
        onPointerMove: e => {
          const drag = dragRef.current
          if (!drag) return
          if (!movedRef.current && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < FLOAT_DRAG_THRESHOLD) return
          movedRef.current = true
          // 指针事件是视觉坐标, 夹取要布局坐标: 混着传会让缩放页里拖动跳位并把错坐标存下来
          const scale = visualScaleOf(e.currentTarget)
          const { x, y } = clamp((drag.left + e.clientX - drag.x) / scale, (drag.top + e.clientY - drag.y) / scale, e.currentTarget)
          e.currentTarget.style.left = `${x}px`
          e.currentTarget.style.top = `${y}px`
          e.currentTarget.style.right = 'auto'
          e.currentTarget.style.bottom = 'auto'
        },
        onPointerUp: e => {
          if (!dragRef.current) return
          dragRef.current = null
          e.currentTarget.releasePointerCapture?.(e.pointerId)
          // 没动过就是点击: 位置不变, 也不该把默认锚定改写成左上角坐标
          if (!movedRef.current) return
          // 落点是视觉坐标, 偏好里存布局坐标: 缩放状态下直接存会让重开后跳位
          const box = e.currentTarget.getBoundingClientRect(), scale = visualScaleOf(e.currentTarget)
          onDrop({ x: Math.round(box.left / scale), y: Math.round(box.top / scale), width: Math.round(box.width / scale) })
        },
      }
    }
    // 悬浮窗自己的快慢档位: 只影响这个窗口的请求节奏, 与列表刷新间隔各管各的
    const FLOAT_INTERVALS = [3, 5, 10, 15, 30], FLOAT_FALLBACK_SECONDS = 10
    // 字号档位与宿主 schema 同源: 这里只负责展示与兜底, 合法性由宿主把关
    const FLOAT_FONT_SCALES = [0.85, 1, 1.15, 1.3, 1.5, 1.75]
    // 档位归一: 定时器、按钮文案与陈旧判定共用同一份取值, 避免非法存量值让三者各说各话
    const floatIntervalOf = floatSeconds => FLOAT_INTERVALS.includes(Number(floatSeconds)) ? Number(floatSeconds) : FLOAT_FALLBACK_SECONDS
    // 悬浮窗字号缩放: 非法值退回 1 倍, 否则整块字号会变成 NaN 而全部失效
    const floatFontOf = scale => FLOAT_FONT_SCALES.includes(Number(scale)) ? Number(scale) : 1
    // 轮询节奏: 全部收市后压到一分钟一拍
    const floatPollDelay = (floatSeconds, quiet) => {
      const base = floatIntervalOf(floatSeconds) * 1000
      return quiet ? Math.max(base, 60 * 1000) : base
    }
    // 异动采样: 判定器要按真实时间归一, 一拍相隔多久得由调用方说清; 轮询档位只当兜底,
    // 实际间隔取相邻两次采样时刻之差——退避与卡顿拉长的空档不能算成"这段一直在动"
    const floatSampleSpacing = floatSeconds => floatIntervalOf(floatSeconds) * 1000
    // 主序列是蜡烛还是面积, 决定重涂时该下发哪一组键名: 两组键名互不相通, 用错等于没涂
    function seriesPaintPlan(theme, isArea) {
      return isArea
        ? { lineColor: theme.up, topColor: theme.up + '4d', bottomColor: theme.up + '07' }
        : { upColor: theme.up, downColor: theme.down, borderUpColor: theme.up, borderDownColor: theme.down, wickUpColor: theme.up, wickDownColor: theme.down }
    }
    // 宿主把主题 token 内联写在 body 的 style 上, 同色系两套主题切换时明暗标记并不变,
    // 只盯着那个标记会整次漏掉换肤。取实际色值当签名, 才算判断了「主题真的变了」。
    // background 也在签名里: 画布底色就铺的是它, canvas 不透明, 漏掉它等于背景永远不换
    const themeSignature = t => [t.background, t.textColor, t.gridLine, t.crosshair, t.up, t.down, t.volumeUp, t.volumeDown, t.cost, t.target, t.EMA, t.BBI, ...t.MA, ...t.BOLL, ...t.MAVOL].join('|')
    // 午休与收盘都不产生新数据, 归同一个安静档
    const QUIET_STATES = new Set(['closed', 'break'])
    const FLOAT_KEY = 'ssb-floating'
    // ids 为空时退回自选前几只, 否则第一次打开会是一张空窗
    // ids 为 null 表示"从没勾过"(退回默认前五只), 空数组表示"明确一只都不盯", 两者不能混
    // collapsed 是缩成球的形态: 只留当前标的的现价与涨跌幅; 球位与窗口位分开存, 缩小只是临时让位
    // ball.x 是球心、ball.y 是球顶; anchor 为 left/right 时球心贴边, 三个字段都由缩小那一刻算出
    const FLOAT_DEFAULT = { open: false, live: true, mode: 'list', ids: null, securityId: null, x: null, y: null, collapsed: false, ball: null, ballAnchor: null }
    // 标记价提醒默认关: 主动打扰必须由用户自己打开, 铃铛在悬浮窗底部
    const ALERT_PREF_KEY = 'ssb-float-alert'
    const ALERT_PREF_DEFAULT = { on: false }
    // 暴涨暴跌通知单独一个开关, 同样默认关: 它比标记价更吵, 不该跟着标记价一起被打开
    const JUMP_PREF_KEY = 'ssb-float-jump'
    const JUMP_PREF_DEFAULT = { on: false }
    const ALERT_FLASH_MS = 5 * 1000
    // 刷新开关的两个图标: 形状即动作, 与其它悬浮窗按钮同一套图标语言
    const pauseIcon = () => h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'currentColor', 'aria-hidden': true, style: { display: 'block' } },
      h('rect', { x: '4', y: '3', width: '2.6', height: '10', rx: '1' }),
      h('rect', { x: '9.4', y: '3', width: '2.6', height: '10', rx: '1' }))
    const playIcon = () => h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'currentColor', 'aria-hidden': true, style: { display: 'block' } },
      h('path', { d: 'M5.2 3.2l6.6 4.8-6.6 4.8z' }))
    // 缩小图标: 一张窗格 + 右下角一颗实心球, 直说"窗口收成球"的结果;
    // 球形与窗格同重量, 14px 下两形之间留缝, 不会糊成一团
    const collapseIcon = () => h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', 'aria-hidden': true, style: { display: 'block' } },
      h('rect', { x: '1.6', y: '2.6', width: '8', height: '6.6', rx: '1.6' }),
      h('circle', { cx: '11.3', cy: '11.2', r: '3.1', fill: 'currentColor', stroke: 'none' }))
    // 返回图标: 左向箭头带回头弯, 与「上一只」的单撇区分开, 不靠文字也知道是回列表
    const backIcon = () => h('svg', { viewBox: '0 0 16 16', width: 15, height: 15, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
      h('path', { d: 'M13 12.4a4.4 4.4 0 0 0-4.4-4.2H4.4' }), h('path', { d: 'M7.2 4.6L3.4 8.2l3.8 3.6' }))
    // 二级菜单入口: 三点等距, 14px 下与其它图标同重量, 不用字符号避免字体差异
    const menuDotsIcon = () => h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'currentColor', 'aria-hidden': true, style: { display: 'block' } },
      h('circle', { cx: '3.4', cy: '8', r: '1.25' }), h('circle', { cx: '8', cy: '8', r: '1.25' }), h('circle', { cx: '12.6', cy: '8', r: '1.25' }))
    // 关闭图标: 菜单项里与文字并列, 取与铃铛同一笔画重量
    const closeIcon = () => h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', 'aria-hidden': true, style: { display: 'block' } },
      h('path', { d: 'M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6' }))
    // 选目标图标: 清单最后一行带勾, 与「已勾选几只」的语义一致
    const pickIcon = () => h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
      h('path', { d: 'M3 4.6h10M3 8h6.2M3 11.4h4.6' }), h('path', { d: 'M9.4 11.2l1.5 1.5 2.4-2.7' }))
    // 铃铛图标: 开与关同形, 关闭是空心轮廓、开启填实, 一眼看出当前是不是在提醒
    const bellIcon = filled => h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, fill: filled ? 'currentColor' : 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true, style: { display: 'block' } },
      h('path', { d: 'M8 2.2a4 4 0 0 0-4 4v3.1l-1 2.2h10l-1-2.2V6.2a4 4 0 0 0-4-4z', strokeLinejoin: 'round' }),
      h('path', { d: 'M6.5 13.2a1.5 1.5 0 0 0 3 0', fill: 'none', strokeLinecap: 'round' }))
    // 异动图标: 一段折线冲到顶再塌下来, 形状直说"暴涨暴跌", 不做成感叹号那种通用爽文符号。
    // 与铃铛、刷新开关一致: 开关只换图形, 不换底色; 开启是方底折线, 关闭是空心轮廓
    const jumpIcon = on => on
      ? h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, fill: 'currentColor', stroke: 'none', 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M1.4 3.4c0-1 .8-1.8 1.8-1.8h9.6c1 0 1.8.8 1.8 1.8v9.2c0 1-.8 1.8-1.8 1.8H3.2c-1 0-1.8-.8-1.8-1.8z' }),
        h('path', { d: 'M3.6 11.4 6.4 6.2l2.6 2.2 3.4-4.6', fill: 'none', stroke: 'var(--ssb-bg)', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }))
      : h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M2 12.4 5.6 7.2 8.4 9.6 14 2.6', strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M14 2.6 10.2 3 13.6 6.4z', strokeLinejoin: 'round' }))
    const SPARK_WHEEL_RATE = 0.002, SPARK_WHEEL_LINE = 16, SPARK_WIDTH = 264, SPARK_HEIGHT = 88, SPARK_AXIS = 40
    // 分时曲线自绘: 只要一条折线加填充, 不值得为它再挂一个图表实例
    function Sparkline({ candles, preClose, marks, scale }) {
      const values = (candles || []).map(c => finiteOr(c.close)).filter(Number.isFinite)
      const [hover, setHover] = React.useState(null)
      const [view, setView] = React.useState({ start: 0, span: 0 })
      const wrapRef = React.useRef(null)
      const dragRef = React.useRef(null)
      const total = values.length
      const width = SPARK_WIDTH, height = SPARK_HEIGHT, plotWidth = width - SPARK_AXIS
      // 滚轮以指针为锚缩放时间窗: React 的 onWheel 走 passive 监听, 只有挂原生监听才拦得住页面滚动。
      // 按像素 delta 连续缩放, 触控板的小步滚动不会被放大成整档跳变
      React.useEffect(() => {
        const element = wrapRef.current
        if (!element) return
        const onWheel = event => {
          event.preventDefault()
          const delta = event.deltaY * (event.deltaMode === 1 ? SPARK_WHEEL_LINE : event.deltaMode === 2 ? height : 1)
          if (!delta) return
          const rect = element.getBoundingClientRect()
          if (!rect.width) return
          const plotRatio = Math.min(1, Math.max(0, ((event.clientX - rect.left) / rect.width) / (plotWidth / width)))
          setView(current => {
            const frame = sparkWindowOf({ total, start: current.start, span: current.span })
            const anchor = frame.start + plotRatio * (frame.span - 1)
            const next = sparkZoomOf({ total, start: frame.start, span: frame.span, anchor, factor: Math.exp(delta * SPARK_WHEEL_RATE) })
            return sparkNormalizeOf({ total, start: next.start, span: next.span })
          })
        }
        element.addEventListener('wheel', onWheel, { passive: false })
        return () => element.removeEventListener('wheel', onWheel)
      }, [total, plotWidth, width, height])
      // 新的分钟到达时, 全天继续全天, 看历史不动, 贴住尾部才跟随
      const previousTotal = React.useRef(total)
      React.useEffect(() => {
        const before = previousTotal.current
        previousTotal.current = total
        if (before === total) return
        setView(current => sparkFollowOf({ before, total, start: current.start, span: current.span }))
      }, [total])
      if (!values.length) return null
      const frame = sparkWindowOf({ total, start: view.start, span: view.span })
      const visible = values.slice(frame.start, frame.end + 1)
      const base = finiteOr(preClose)
      // 纵轴只由可见价格决定; 全天视图额外纳入昨收, 缩放后昨收不挤压可见段
      const range = sparkRangeOf({ values: visible, preClose: frame.span === total ? preClose : null, scale })
      const low = range.low, high = range.high, priceSpan = high - low || 1
      const yOf = value => height - ((value - low) / priceSpan) * height
      const xOf = index => frame.span <= 1 ? plotWidth / 2 : ((index - frame.start) / (frame.span - 1)) * plotWidth
      const line = visible.map((value, offset) => `${offset ? 'L' : 'M'}${xOf(frame.start + offset).toFixed(1)},${yOf(value).toFixed(1)}`).join('')
      const hovered = hover != null && hover >= frame.start && hover <= frame.end ? hover : null
      const picked = hovered == null ? null : candles?.[hovered]
      const price = picked ? finiteOr(picked.close) : NaN
      const pct = Number.isFinite(price) && Number.isFinite(base) && base ? (price - base) / base * 100 : null
      // 标记线常驻, 但只画落在可视区间里的: 超范围的标记不显示, 也不改缩放
      const lines = (marks || []).map(mark => ({ mark, y: yOf(mark.price) })).filter(entry => entry.y >= 0 && entry.y <= height)
      const ticks = sparkTicksOf({ low, high, scale })
      // 标签精度由步长本身推: 步长 0.1 却按两位显示会把 10.1 与 10.15 印成同一串; 2.5 档要多一位
      const tickStep = ticks.length > 1 ? Math.abs(ticks[1] - ticks[0]) : 1
      const tickDigits = decimalsOf(tickStep)
      const hoverAt = event => {
        const rect = event.currentTarget.getBoundingClientRect()
        if (!rect.width) return null
        const ratio = (event.clientX - rect.left) / rect.width
        // 指针落在右侧刻度区时不算读数: 那里没有曲线
        if (ratio > plotWidth / width) return null
        return frame.start + sparkIndexAt(ratio * width / plotWidth, frame.span)
      }
      const down = event => {
        if (event.button !== 0) return
        dragRef.current = { x: event.clientX, start: frame.start, span: frame.span, moved: false }
        event.currentTarget.setPointerCapture?.(event.pointerId)
      }
      const move = event => {
        const drag = dragRef.current
        if (drag && !(event.buttons & 1)) { dragRef.current = null; return }
        if (drag) {
          const dx = event.clientX - drag.x
          if (Math.abs(dx) >= SPARK_DRAG_THRESHOLD) drag.moved = true
          if (drag.moved) {
            const delta = Math.round((-dx / Math.max(1, plotWidth)) * drag.span)
            const next = sparkPanOf({ total, start: drag.start, span: drag.span, delta })
            setView(sparkNormalizeOf({ total, start: next.start, span: next.span }))
            setHover(null)
            return
          }
        }
        setHover(hoverAt(event))
      }
      const up = event => {
        if (!dragRef.current) return
        dragRef.current = null
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
      }
      const reset = () => { setView({ start: 0, span: 0 }); setHover(null) }
      return h('div', { ref: wrapRef, className: 'ssb-float-spark-wrap', title: '滚轮缩放时间，拖动平移，双击复位', 'data-window-start': frame.start, 'data-window-span': frame.span, onPointerDown: down, onPointerMove: move, onPointerUp: up, onPointerCancel: up, onLostPointerCapture: () => { dragRef.current = null }, onPointerLeave: () => setHover(null), onDoubleClick: reset },
        h('svg', { className: 'ssb-float-spark', viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': '分时走势' },
          Number.isFinite(base) ? h('line', { className: 'ssb-float-base', x1: 0, x2: plotWidth, y1: yOf(base), y2: yOf(base) }) : null,
          ...lines.map(entry => h('line', { key: entry.mark.id, className: `ssb-float-markline ssb-float-markline-${entry.mark.kind}`, x1: 0, x2: plotWidth, y1: entry.y, y2: entry.y })),
          h('path', { className: 'ssb-float-area', d: `${line}L${plotWidth},${height}L0,${height}Z` }),
          h('path', { className: 'ssb-float-line', d: line }),
          hovered == null ? null : h('line', { className: 'ssb-float-cursor', x1: xOf(hovered), x2: xOf(hovered), y1: 0, y2: height }),
          hovered == null || !Number.isFinite(price) ? null : h('circle', { className: 'ssb-float-dot', cx: xOf(hovered), cy: yOf(price), r: 2.5 })),
        h('div', { className: 'ssb-float-axis', 'aria-hidden': true },
          ...ticks.flatMap(tick => {
            const top = `${Math.min(96, Math.max(4, ((high - tick) / priceSpan) * 100))}%`
            return [
              h('span', { key: `tick-${tick}`, className: 'ssb-float-tick', style: { top } }),
              h('span', { key: `value-${tick}`, className: 'ssb-float-tick-value', style: { top } }, priceTextOf(tick, tickDigits)),
            ]
          })),
        hovered == null || !picked ? null : h('div', { className: 'ssb-float-hover' },
          h('span', null, candleTimeText(picked)),
          h('strong', { className: `ssb-number${toneClass(pct)}` }, Number.isFinite(price) ? priceTextOf(price, scale) : '—'),
          h('span', { className: toneClass(pct).trim() }, pct == null ? '' : `${signed(pct.toFixed(2))}%`)))
    }
    // 二级菜单: 选目标与关闭收在这里 —— 缩小为悬浮球是高频动作, 留在标题条一键可达。
    // 只做渲染: 收起菜单与归还焦点由标题条的 dismiss 统一处理, 否则每加一项都要记得先关浮层
    function FloatMenu({ container, picker, picked, onPicker, onClose }) {
      return h('div', { ref: container, className: 'ssb-float-menu', role: 'menu', 'aria-label': '盯盘操作' },
        h('button', { type: 'button', role: 'menuitem', className: 'ssb-float-menu-item', onClick: onPicker },
          pickIcon(), picker ? '完成选择' : '选择观测目标', h('span', { className: 'ssb-float-menu-meta' }, `${picked.length} 只`)),
        h('div', { className: 'ssb-float-menu-sep', role: 'separator' }),
        h('button', { type: 'button', role: 'menuitem', className: 'ssb-float-menu-item ssb-float-menu-danger', onClick: onClose },
          closeIcon(), '关闭悬浮盯盘'))
    }
    // 悬浮窗的各块只做渲染: 业务状态、轮询与提醒都留在 FloatingTicker, 这里只接数据与回调。
    // 例外是浮层开关这种瞬时 UI 态: 它不参与持久化与轮询, 提到上层只会让父组件多一个无关状态
    // 标题条: 身份 + 返回(仅图形模式) + 缩小 + 二级菜单入口。形态不占按钮: 列表双击进图, 图里退回列表。
    // 翻页同样不属于标题条, 它与「第几只」一起落在底栏 —— 原来 8 个可点目标争 264px,
    // 名称(唯一可伸缩项)只剩 38.7px, 两个字就出省略号
    function FloatHeader({ mode, picker, current, picked, onMode, onPicker, onClose, onCollapse }) {
      const [menu, setMenu] = React.useState(false)
      const triggerRef = React.useRef(null), menuRef = React.useRef(null)
      // 菜单打开时焦点进首项, 收起时还给触发点: 否则键盘用户要从文档头重新 Tab 回来
      React.useEffect(() => {
        if (menu) menuRef.current?.querySelector('[role="menuitem"]')?.focus()
      }, [menu])
      // 浮层不收起会盖住底下的读数: 点外面、按 Esc 都收起
      React.useEffect(() => {
        if (!menu) return
        const away = event => {
          if (menuRef.current?.contains(event.target) || triggerRef.current?.contains(event.target)) return
          setMenu(false)
        }
        // 菜单内方向键循环、Home/End 到两端: 只有两项也得能走到第二项
        const items = () => [...(menuRef.current?.querySelectorAll('[role="menuitem"]') || [])]
        const jump = event => {
          const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
          const edge = { Home: 0, End: -1 }[event.key]
          if (step == null && edge == null) return false
          const list = items()
          if (!list.length) return true
          const at = list.indexOf(document.activeElement)
          const next = at < 0 ? (step > 0 ? 0 : list.length - 1) : (at + step + list.length) % list.length
          list[edge == null ? next : edge === 0 ? 0 : list.length - 1].focus()
          return true
        }
        // 焦点离开这一层就收起: Tab 走到列表行后菜单不该继续压在图上面
        // Esc 只该关这一层: 捕获阶段拦下并停止传播, 否则宿主的下层浮层会被一起关掉
        const keys = event => {
          if (event.key === 'Tab') { setMenu(false); return }
          if (jump(event)) { event.preventDefault(); return }
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          setMenu(false)
          triggerRef.current?.focus()
        }
        document.addEventListener('pointerdown', away)
        document.addEventListener('keydown', keys, true)
        return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', keys, true) }
      }, [menu])
      const dismiss = action => { setMenu(false); triggerRef.current?.focus(); action }
      return h('div', { className: 'ssb-float-head' },
        h('div', { className: 'ssb-float-id' },
          h('span', { className: 'ssb-float-name', title: current ? `${current.officialName} ${current.code}` : '' }, picker ? '选择观测目标' : mode === 'kline' && current ? (current.alias || current.officialName) : '盯盘'),
          mode === 'kline' && !picker && current ? h('span', { className: 'ssb-float-code' }, current.code) : null,
          // 列表模式没有单只身份: 只数用徽标挂在标题后; 底栏那行的同一个数还带着最旧价时刻
          !picker && mode !== 'kline' ? h('span', { className: 'ssb-float-count' }, picked.length) : null),
        h('div', { className: 'ssb-float-tools' },
          // 返回只在图形模式出现: 那里没有别的出口, 且此时标题条只剩三个目标
          mode === 'kline' && !picker ? h('button', { type: 'button', className: 'ssb-float-back', 'aria-label': '返回列表', title: '返回列表', onClick: () => onMode('list') }, backIcon()) : null,
          h('button', { type: 'button', className: 'ssb-float-icon', 'aria-label': '缩小为悬浮球', title: '缩小为悬浮球，只显示当前标的的现价与涨跌幅', onClick: e => onCollapse(e) }, collapseIcon()),
          h('button', { ref: triggerRef, type: 'button', className: `ssb-float-icon${menu ? ' ssb-float-menu-open' : ''}`, 'aria-label': '盯盘菜单', 'aria-haspopup': 'menu', 'aria-expanded': menu, title: '更多操作', onClick: () => setMenu(open => !open) }, menuDotsIcon())),
        menu ? h(FloatMenu, { container: menuRef, picker, picked, onPicker: () => dismiss(onPicker(!picker)), onClose: () => dismiss(onClose()) }) : null)
    }
    // 悬浮球: 缩小后只报当前标的的现价与涨跌幅, 点一下回到完整悬浮窗。
    // 名称、涨跌与更新状态不进球面, 只进读屏文案与悬浮提示, 球面不写第二行字
    function FloatBall({ current, last, pct = null, stale = false, unknown = false, error = '' }) {
      const price = Number.isFinite(last) ? priceTextOf(last, current?.priceScale) : '—'
      const level = current ? `${current.alias || current.officialName} ${current.code} ${price}${pct == null ? '' : ` ${signed(pct.toFixed(2))}%`}` : '未选择标的'
      const state = error ? `，更新失败：${error}` : stale ? '，数据已过时' : unknown ? '，价格时刻未知' : ''
      // 停在旧价上必须留可见信号: 球面不写字, 陈旧与失败各用一个告警色圆点
      const signal = error ? ' ssb-float-ball-error' : stale || unknown ? ' ssb-float-ball-stale' : ''
      return h('button', { type: 'button', className: `ssb-float-ball${toneClass(pct)}${signal}`, 'aria-label': `悬浮盯盘已缩小：${level}${state}，点击展开` },
        // 现价留正文色, 涨跌幅单独一颗同色浅底的小胶囊: 一行两段读数各有各的容器, 不再是两串数字并排
        h('span', { className: 'ssb-float-ball-quote' },
          h('span', { className: 'ssb-float-ball-price' }, price),
          pct == null ? null : h('span', { className: 'ssb-float-ball-pct' }, `${signed(pct.toFixed(2))}%`)))
    }
    // 缩小形态的外壳: 球就是拖动把手, 点一下展开。
    // 拖动结束浏览器仍会派发 click, 所以用位移标记区分, 否则拖完球会立刻弹回完整窗。
    // 悬停卡片挂在指针移动上: 缩小后鼠标正停在球上, pointerenter 会让卡片立刻弹出来,
    // 只有真的动过光标才算悬停。球上没有名字, 卡片顶上补名称、现价与涨跌幅
    function FloatMini({ elementRef, drag, greenUp = '', alerting = false, style, current, last, pct, stale, unknown, error, tip = null, tipLines = [], onTip, onLeave, onExpand }) {
      const enter = event => {
        if (tip || drag.dragging?.()) return
        const rect = event.currentTarget.getBoundingClientRect()
        onTip?.({ kind: 'rect', left: rect.left, top: rect.top, width: rect.width, height: rect.height })
      }
      const name = displayNameOf(current)
      const quote = current ? h('div', { className: `ssb-row-tip-quote ssb-number${toneClass(pct)}` },
        h('span', null, Number.isFinite(last) ? priceTextOf(last, current.priceScale) : '—'),
        h('span', null, pct == null ? '—' : `${signed(pct.toFixed(2))}%`)) : null
      return h('div', {
        ref: elementRef, className: `ssb-float ssb-float-mini${greenUp}${alerting ? ' ssb-float-alerting' : ''}`, role: 'complementary', 'aria-label': '悬浮盯盘（已缩小）', style,
        onPointerDown: event => { onLeave?.(); drag.onPointerDown(event) }, onPointerMove: event => { enter(event); drag.onPointerMove(event) }, onPointerUp: drag.onPointerUp, onPointerCancel: drag.onPointerUp,
        onPointerLeave: () => onLeave?.(),
        onClick: () => { if (!drag.movedRef.current) onExpand() },
      },
        React.createElement('style', { 'data-plugin': '@mzzsfy/dsh-stock-assistant', dangerouslySetInnerHTML: { __html: CSS } }),
        h(FloatBall, { current, last, pct, stale, unknown, error }),
        tip && (name || tipLines.length) ? h(tools.Tooltip, { anchor: tip },
          h('div', { className: `ssb-row-tip${greenUp}` },
            name ? h('div', { className: 'ssb-row-tip-head' }, name, current ? h(React.Fragment, null, ' ', h('span', { className: 'ssb-row-tip-code' }, current.code)) : null) : null,
            quote,
            ...tipLines.map((row, index) => h('div', { key: index, className: row.tone || undefined }, row.text)))) : null)
    }
    // 选择器平铺全部标的，避免多标签重复列出同一只股票
    function FloatPicker({ order, items, picked, onPicked, onDone }) {
      const toggleMany = (ids, on) => { const set = new Set(picked); ids.forEach(id => on ? set.add(id) : set.delete(id)); onPicked([...set]) }
      // 与 tagTabs 同口径: 只有确实存在的标的参与勾选, 否则渲染时读不到名字会整块浮窗消失
      const ids = order.filter(id => items[id])
      const allOn = ids.length > 0 && ids.every(id => picked.includes(id))
      return h('div', { className: 'ssb-float-picker' }, ...(ids.length
        ? [
          // 头部常驻: 标的行多到超出浮窗高度时, 计数与「完成」不能跟着滚走
          h('div', { key: 'summary', className: 'ssb-picker-head' },
            h('span', null, `已选 ${ids.filter(id => picked.includes(id)).length}/${ids.length}`),
            h('button', { type: 'button', className: 'ssb-picker-all', onClick: () => toggleMany(ids, !allOn) }, allOn ? '全不选' : '全选'),
            // 「完成」归选择器自己: 标题条上不占图标位, 勾完不用回头找出口
            h('button', { type: 'button', className: 'ssb-picker-all', 'aria-label': '完成选择', onClick: onDone }, '完成')),
          // 只有标的行滚动: 勾完最后一只时出口仍在原位
          h('div', { key: 'list', className: 'ssb-picker-scroll' },
            h('p', { key: 'order-hint', className: 'ssb-picker-hint' }, '跟随自选页手动排序'),
            ...ids.map(id => h(Toggle, { key: id, label: items[id].alias || items[id].officialName, checked: picked.includes(id), onChange: () => toggleMany([id], !picked.includes(id)) }))),
        ]
        : [h('p', { key: 'empty', className: 'ssb-muted' }, '自选为空，先去自选页添加标的'),
          h('div', { key: 'empty-exit', className: 'ssb-picker-head ssb-picker-exit' },
            h('button', { type: 'button', className: 'ssb-picker-all', 'aria-label': '完成选择', onClick: onDone }, '完成'))]))
    }
    function FloatList({ picked, items, securityId, entryOf, onPick, onOpen, onTip, onLeave, onScroll }) {
      return h('div', { className: 'ssb-float-list', onScroll },
        ...(picked.length ? picked.map(id => {
          const item = items[id], quote = entryOf(id)?.quote
          // 缺昨收时退回服务端归一好的涨跌幅: 判断涨跌色的条件与取数口径保持一致
          const change = quote?.last == null || quote?.previousClose == null ? finiteOr(quote?.changePct) : ratioPctOf(quote.last, quote.previousClose)
          // 盈亏是单只票的深度读数, 只归图形模式: 列表要保持一只票一行, 不换行塞第二行
          const selected = id === securityId
          // 单击只换选中行, 双击才进图: 列表是用来扫读的, 误点不该把整窗换成图。
          // 代号不进列表行: 平时没人看它, 却要吃掉名称的宽度; 悬停卡片上再给
          return h('button', { key: id, type: 'button', className: `ssb-float-row${selected ? ' ssb-float-row-on' : ''}`, 'aria-current': selected || undefined, onClick: () => onPick(id),
            // Enter 与双击同义: 形态切换没有按钮后, 键盘用户也要能进图; preventDefault 挡掉按键合成的 click
            onKeyDown: event => { if (event.key !== 'Enter') return; event.preventDefault(); onOpen(id) },
            onDoubleClick: () => onOpen(id), onPointerEnter: event => onTip(id, event), onPointerLeave: onLeave },
            h('span', { className: 'ssb-float-row-name' }, item.alias || item.officialName),
            h('span', { className: `ssb-float-row-price ssb-number${toneClass(change)}` }, priceTextOf(quote?.last, item.priceScale)),
            h('span', { className: `ssb-float-row-pct ssb-number${toneClass(change)}` }, change == null ? '—' : `${signed(Number(change).toFixed(2))}%`))
        }) : [h('p', { className: 'ssb-muted' }, '未选择标的，点 ⋯ 勾选')]))
    }
    // 离线兜底提示: 当日缓存说出是哪一次成功的, 追加过报价点也要说清补了几个——都不能让用户以为这是实时分时
    function offlineText(offline, now = Date.now()) {
      if (!offline) return ''
      return `离线：当日缓存 ${clockText(offline.cachedAt, now)}${offline.appended ? `，补 ${offline.appended} 个报价点` : ''}`
    }
    // 离线提示的前缀: 浮窗图下与详情页元信息共用同一句话, 免得两处说法不一致
    const offlinePrefix = (offline, now = Date.now()) => offline ? `${offlineText(offline, now)} · ` : ''
    // 数值一律先过 finiteOr: Number(null) 是 0, 会把缺失的昨收当成真实的 0 交给下游
    function floatReadout({ candles, trendData, quote }) {
      return { last: finiteOr(candles?.at(-1)?.close ?? quote?.last), base: finiteOr(trendData?.preClose ?? quote?.previousClose) }
    }
    function FloatChart({ securityId, current, candles, preClose, error, last, pct, offline }) {
      const pl = costPlOf(current.marks, last)
      // 录了数量就报仓位金额: 浮窗是盯盘主界面, 只给每股百分比看不出实际盈亏
      const motive = pl?.amount != null && current.quantity ? pl.amount * current.quantity : null
      return h(React.Fragment, null,
        h('div', { className: `ssb-float-quote ssb-number${toneClass(pct)}` },
          h('span', { className: 'ssb-float-price' }, Number.isFinite(last) ? priceTextOf(last, current.priceScale) : '—'),
          h('span', { className: 'ssb-float-pct' }, pct == null ? '—' : `${signed(pct.toFixed(2))}%`),
          pl ? h('span', { className: `ssb-float-pl ssb-number${toneClass(pl.pct) || ' ssb-muted'}`, title: `成本 ${priceTextOf(pl.base, current.priceScale)} · ${plUnitOf(current.instrument === 'crypto')} ${plAmountOf(pl, current.priceScale)}${current.quantity ? ` × ${current.quantity}` : ''}` }, motive == null ? `盈亏 ${plTextOf(pl)}` : `仓位 ${motive > 0 ? '+' : ''}${formatAmount(motive, { zeroIsMissing: false })}（${plTextOf(pl)}）`) : null),
        !error || candles?.length ? h('div', { className: `ssb-float-chart${toneClass(pct)}` }, h(Sparkline, { key: securityId, candles, preClose, marks: current.marks, scale: current.priceScale })) : null,
        error ? h('p', { className: 'ssb-float-error', role: 'status' }, error) : null,
        offline ? h('p', { className: 'ssb-float-offline' }, offlineText(offline)) : null,
        // 标记价常驻一行: 图里画得出的是范围内的横线, 范围外的用这行交代, 不必悬停才知道
        (current.marks || []).length ? h('div', { className: 'ssb-float-marks' }, ...(current.marks || []).map(mark => h('span', { key: mark.id, className: mark.kind === 'cost' ? 'ssb-legend-cost' : 'ssb-legend-target' }, `${mark.kind === 'cost' ? '成本' : '卖价'} ${priceTextOf(mark.price, current.priceScale)}`))) : null)
    }
    function FloatFoot({ mode, securityId, picked, current, stamp, stale, unknown, alertOn, jumpOn, error, liveOn, paused, refresh, onBell, onJump, onLive, onDetail, onStep }) {
      const stampName = mode === 'list' && picked.length > 1 ? '最早已知价格时刻' : '价格时刻'
      const stampTitle = stamp == null ? (unknown ? '价格时刻未知' : '尚未取到行情')
        : `${stampName} ${timeText(stamp)}${unknown ? '，部分价格时刻未知' : ''}${stale ? '，数据已过时' : ''}`
      const stampLabel = `${picked.length} 只，${stampTitle}`
      const stampText = stamp == null ? (unknown ? ' · 时刻未知' : '') : ` · ${clockText(stamp)}${unknown ? ' · 部分未知' : ''}`
      const refreshLabel = !picked.length ? '还没有勾选观测目标' : error ? `更新失败：${error}，点击重试` : paused ? '面板已暂停采集，浮窗同步停拍；在面板「更多」里恢复' : liveOn ? `行情每 ${refresh} 秒自动刷新，点击暂停` : '自动刷新已暂停，点击恢复'
      // 翻页只在图形模式、且确实有多只可翻时出现: 序号是「第几只」, 箭头就贴着序号
      const steppable = mode === 'kline' && picked.length > 1 && !!securityId
      // 步长与无障碍名称显式传入: 图标换成别的字符时不该连带改掉行为
      const nav = (delta, label) => h('button', { type: 'button', className: 'ssb-float-icon', 'aria-label': label, title: label, onClick: () => onStep(delta) }, delta < 0 ? '‹' : '›')
      return h('div', { className: 'ssb-float-foot' },
        h('div', { className: 'ssb-float-nav' },
          steppable ? nav(-1, '上一只') : null,
          h('span', { className: `ssb-float-stamp${stale ? ' ssb-float-stamp-stale' : ''}`, title: stampTitle, 'aria-label': stampLabel },
            `${mode === 'kline' && securityId ? `${picked.indexOf(securityId) + 1}/${picked.length}` : `${picked.length} 只`}${stampText}`),
          steppable ? nav(1, '下一只') : null),
        h('button', { type: 'button', className: `ssb-float-icon ssb-float-bell${alertOn ? ' on' : ''}`, 'aria-label': alertOn ? '关闭标记价提醒' : '开启标记价提醒', 'aria-pressed': alertOn, title: alertOn ? '标记价提醒已开启：现价穿越成本或卖价时通知' : '标记价提醒已关闭', onClick: onBell }, bellIcon(alertOn)),
        h('button', { type: 'button', className: `ssb-float-icon ssb-float-jump${jumpOn ? ' on' : ''}`, 'aria-label': jumpOn ? '关闭暴涨暴跌通知' : '开启暴涨暴跌通知', 'aria-pressed': jumpOn, title: jumpOn ? '暴涨暴跌通知已开启：短时间内的急速涨跌会提醒' : '暴涨暴跌通知已关闭', onClick: onJump }, jumpIcon(jumpOn)),
        h('button', { type: 'button', className: `ssb-float-icon ssb-float-live${error ? ' ssb-float-live-error' : ''}`, 'aria-label': !picked.length ? '自动刷新不可用' : paused ? '面板已暂停采集' : error ? '重试自动刷新' : liveOn ? '暂停自动刷新' : '恢复自动刷新', 'aria-pressed': liveOn, title: refreshLabel, disabled: !picked.length || paused, onClick: onLive }, liveOn ? pauseIcon() : playIcon()),
        h('button', { type: 'button', className: 'ssb-float-icon', 'aria-label': '打开详情', title: securityId ? `打开 ${current?.alias || current?.officialName} 详情` : '还没有可打开的标的', disabled: !securityId, onClick: onDetail }, '⤢'))
    }
    function FloatingTicker({ runtime }) {
      const state = React.useSyncExternalStore(runtime.subscribe, runtime.getSnapshot, runtime.getSnapshot)
      const [floating, setFloating] = usePref(FLOAT_KEY, FLOAT_DEFAULT)
      const [fetched, setFetched] = React.useState(null)
      const [quoteError, setQuoteError] = React.useState('')
      const [retryTick, setRetryTick] = React.useState(0)
      const epoch = state.data?.serverEpoch, revision = state.data?.routingRevision
      const [picker, setPicker] = React.useState(false)
      const items = state.data?.control?.watchlist?.items || {}
      const order = (state.data?.control?.watchlist?.order || []).filter(id => items[id]).sort((a, b) => pinnedFirst(items, a, b))
      // 勾选只决定成员，显示顺序始终取自选手动顺序
      const pickedIds = new Set(Array.isArray(floating.ids) ? floating.ids : order.slice(0, 5))
      const picked = order.filter(id => pickedIds.has(id))
      const mode = floating.mode === 'kline' ? 'kline' : 'list'
      const open = !!floating.open
      // 缩成球只是显示形态: 打开状态、轮询与提醒都不变, 否则缩小期间价格会停更
      const collapsed = floating.collapsed === true
      React.useEffect(() => {
        runtime.setFloatingOpen(open)
        return () => runtime.setFloatingOpen(false)
      }, [runtime, open])
      const [lastChartId, setLastChartId] = React.useState(null)
      const preferredId = picked.includes(floating.securityId) ? floating.securityId : null
      const chartFallbackId = mode === 'kline' && picked.includes(lastChartId) ? lastChartId : null
      const securityId = preferredId ?? chartFallbackId ?? picked[0] ?? null
      const update = next => setFloating(next)
      // 快照短暂落后时只在本页选择替代项，不能覆盖其他标签页的选择
      React.useEffect(() => {
        setLastChartId(open && mode === 'kline' ? securityId : null)
      }, [open, mode, securityId])
      // 拖动落点按形态分派: 窗口存左上角, 球存球心与球顶
      const drag = useFloatingDrag(next => collapsed ? update({ ball: { x: next.x + next.width / 2, y: next.y }, ballAnchor: null }) : update({ x: next.x, y: next.y }))
      // 保存的坐标只在渲染时收敛, 不改写偏好: 窗口放大回原尺寸要回到用户拖到的位置
      const floatRef = React.useRef(null)
      const floatBox = useFloatBox(floatRef, open, collapsed ? 'mini' : 'card')
      // 悬浮窗节奏取自独立偏好, 列表间隔不再参与
      const floatRefresh = floatIntervalOf(state.data?.control?.preferences?.floatRefreshSeconds)
      const floatSpacing = floatSampleSpacing(floatRefresh)
      // 悬浮窗字号缩放: 位置/尺寸不受影响, 只放大文字与行高 —— 球和窗口都是固定像素布局,
      // 整体 scale 会把可用区域一起缩掉
      const floatFont = floatFontOf(state.data?.control?.preferences?.floatFontScale)
      // 本地报价只在产生它的宿主和路由代际内参与择优。
      const own = fetched && fetched.epoch === epoch && fetched.revision === revision ? fetched : null
      const entryOf = id => latestQuoteEntry(own, state.data, id)
      const quoteOf = id => entryOf(id)?.quote
      const allQuiet = picked.every(id => QUIET_STATES.has(quoteOf(id)?.sessionState))
      // 暴涨暴跌通知: 判定器按标的各存一份, 只喂"这一次取回来的成交价", 采样时刻用刚收到报价的那一刻
      const [jump, setJump] = usePref(JUMP_PREF_KEY, JUMP_PREF_DEFAULT)
      const jumpOn = jump.on === true
      // 灵敏度跟着控制记录走: 改了要按新门槛重建判定器, 旧的常态样本不是新配置下攒的
      const jumpLevel = normalizeSensitivity(state.data?.control?.preferences?.jumpSensitivity ?? JUMP_SENSITIVITY.default)
      const jumpDetectors = React.useRef(new Map())
      // 每只标的上一拍喂进去的报价指纹: 缓存命中时整份快照与上一拍逐字段相同, 重复喂会撑大变率甚至刷出假异动
      const jumpFeeds = React.useRef(new Map())
      const jumpWanted = React.useRef(false)
      const jumpSample = React.useCallback((data, securities, panel) => {
        if (!jumpWanted.current) return
        const now = Date.now(), hub = typeof window === 'undefined' ? null : window.__dshNotify
        // 响应包含全部自选；只采样这拍勾选的证券，迟到的响应也不能绕过较新的失败记录。
        for (const { id } of securities) {
          const entry = data.quotes[id], target = items[id]
          if (!target || !liveAlertQuote(entry, now, floatRefresh) || latestQuoteEntry(data, panel, id) !== entry) continue
          const quote = entry.quote
          // 停牌、竞价撮合与收盘后的价格不是这一拍走出来的, 收市时更不该把整段缺口当成一次异动
          if (quote.sessionState === 'auction') continue
          const price = finiteOr(quote?.last)
          if (!Number.isFinite(price) || !(price > 0)) continue
          // 判定器按本拍成交量做量能确认: 累计量报价相邻两拍做差才是本拍量;
          // 滚动 24h 报价的 volume 是窗口总量, 不是累计量, 与缺量一样只按价格判
          const volume = quote?.previousCloseKind === 'rolling24h' ? undefined : finiteOr(quote?.volume)
          // 同一份报价不重复喂: 指纹包含价格与来源时刻, 缓存命中返回的旧快照会被这一行挡掉
          const fingerprint = `${price}|${quote.quoteAt}|${quote.volume ?? ''}`
          if (jumpFeeds.current.get(id) === fingerprint) continue
          jumpFeeds.current.set(id, fingerprint)
          let detector = jumpDetectors.current.get(id)
          if (!detector) { detector = createJumpDetector({ ...sensitivityConfig(jumpLevel), spacing: floatSpacing }); jumpDetectors.current.set(id, detector) }
          const verdict = detector.feed({ at: now, price, volume: Number.isFinite(volume) && volume >= 0 ? volume : undefined })
          if (!verdict?.fire) continue
          const name = target.alias || target.officialName
          const digits = target.priceScale
          deliverMarkAlert({
            alert: jumpAlertText({ name, event: verdict.event, price: value => priceTextOf(value, digits), clock: value => clockText(value, now) }),
            // 键带标的与方向: 桥接那边的去重表是共享的, 同一只票的暴涨与暴跌是两件事
            key: `stock:jump:${id}:${verdict.dir > 0 ? 'up' : 'down'}:${verdict.event.fromAt}`,
            hub, blink: startAlertBlink, flash: flashAlert, notify: sendBrowserNotification,
          })
        }
      }, [items, floatRefresh, jumpLevel])
      React.useEffect(() => {
        for (const detector of jumpDetectors.current.values()) detector.setSensitivity(jumpLevel)
      }, [jumpLevel])
      // 刷新档位变化后同步采样口径:间隔变化会改变同样时间跨度的拍数,灵敏度换算不能沿用旧档
      React.useEffect(() => {
        for (const detector of jumpDetectors.current.values()) detector.setSpacing(floatSpacing)
      }, [floatSpacing])
      // 判定器只在该跟着刷新的时候吃数据: 关掉开关、收起窗口或暂停行情时一拍都不喂
      jumpWanted.current = jumpOn && open && floating.live !== false && !!picked.length
      useFloatingPolling({ runtime, open, picked, items, live: floating.live, paused: state.paused, floatSeconds: floatRefresh, allQuiet, epoch, revision, retryTick, setFetched, setError: setQuoteError, onSample: jumpSample })
      const trading = TRADING_STATES.includes(quoteOf(securityId)?.sessionState) || !quoteOf(securityId)?.sessionState
      React.useSyncExternalStore(runtime.subscribeTrend, runtime.trendRevision, runtime.trendRevision)
      // 缩成球时没有图: 分时停拍, 展开后按需重拉
      const showTrend = open && !collapsed && mode === 'kline' && !picker && floating.live !== false && !state.paused
      const trendConsumer = useChartPolling({ enabled: showTrend, runtime, securityId, context: showTrend ? runtime.trendContext(securityId) : null, trading, reset: state.klineReset })
      const trendData = mode === 'kline' && securityId ? runtime.getTrend(securityId) : null
      const trendQuote = entryOf(securityId), timezone = items[securityId]?.timezone
      React.useEffect(() => {
        if (showTrend && document.visibilityState === 'visible') runtime.updateTrendQuote(securityId, timezone, trendQuote)
      }, [runtime, showTrend, securityId, timezone, trendQuote, trendData])
      // 标记价提醒的开关与瞬时高亮都是本组件的常驻状态: 必须在提前 return 之前声明
      const [alert, setAlert] = usePref(ALERT_PREF_KEY, ALERT_PREF_DEFAULT)
      const prefError = usePrefError()
      const [alerting, setAlerting] = React.useState(false)
      const [rowTip, setRowTip] = React.useState(null)
      // 球的悬停卡片与列表行分开: 球态下没有列表, 行提示不该被列表的滚动/离开清掉
      const [ballTip, setBallTip] = React.useState(null)
      const alertTimer = React.useRef(null)
      const alertStates = React.useRef({})
      const alertOn = alert.on === true
      const alertWatch = picked.map(id => {
        const entry = entryOf(id), quote = entry?.quote
        const marks = (items[id]?.marks || []).map(mark => `${mark.id}:${mark.kind}:${mark.price}`).join(',')
        return [id, entry?.health, quote?.last, quote?.quoteAt, quote?.delayKind, quote?.sessionState, marks].join('|')
      }).join(';')
      const flashAlert = () => {
        setAlerting(true)
        clearTimeout(alertTimer.current)
        alertTimer.current = setTimeout(() => setAlerting(false), ALERT_FLASH_MS)
      }
      React.useEffect(() => {
        // 暂停刷新时不判穿越: 面板行情仍在变, 靠它提醒会与"价格不会自己更新"的承诺打架
        if (!alertOn || !open || !picked.length || floating.live === false) return
        const hub = typeof window === 'undefined' ? null : window.__dshNotify
        const now = Date.now()
        for (const id of picked) {
          // 停牌或无成交时 last 是 null: 不能 Number(null) 成 0, 否则会报"现价 0.00 跌破成本"并吞掉真实提醒
          const entry = entryOf(id)
          if (!liveAlertQuote(entry, now, floatRefresh)) continue
          const target = items[id], price = finiteOr(entry.quote.last)
          if (!Number.isFinite(price) || !(target?.marks || []).length) continue
          for (const mark of target.marks) {
            // 键带插件前缀: 桥接那边的去重表是共享的, 不能让别家同形键把提醒吞掉
            const key = `stock:${id}|${mark.id}`
            const prev = alertStates.current[key] || {}
            const verdict = markAlertOf({ mark, price, prev: prev.side, lastFiredAt: prev.at, now })
            alertStates.current[key] = { side: verdict.side, at: verdict.fire ? now : prev.at }
            if (!verdict.fire) continue
            deliverMarkAlert({ alert: markAlertText({ name: target.alias || target.officialName, price, mark, scale: target.priceScale }), key, hub, blink: startAlertBlink, flash: flashAlert, notify: sendBrowserNotification })
          }
        }
      }, [alertWatch, alertOn, open, floating.live, floatRefresh])
      // 关掉开关就清空判定器: 再打开时从当下的行情重新积累常态, 不拿关掉期间的缺口当异动
      React.useEffect(() => { if (!jumpOn) { jumpDetectors.current.clear(); jumpFeeds.current.clear() } }, [jumpOn])
      // 卸载时清掉本组件的定时器与标题闪烁, 不能把降级提示留在宿主标题上
      React.useEffect(() => () => { clearTimeout(alertTimer.current); stopAlertBlink() }, [])
      // 切模式/开关面板时行浮层必须收掉: 列表已经不在, 留着就是一块幽灵卡片
      React.useEffect(() => { setRowTip(null) }, [mode, picker, open, collapsed])
      if (!open) return null
      // 坐标写坏(NaN/非数值)时退回默认右下角锚定: 拿 NaN 当 left 会让整张卡消失
      const viewport = viewportOf()
      // 展开态是定宽卡片: 换态后测量还停在缩小形态时先用样式契约的宽度兜底,
      // 否则首帧按球宽夹取, 面板右缘会先溢出视口再跳回来(球越宽偏得越多)
      const cardWidth = floatBox.shape === 'card' ? floatBox.width : FLOAT_WIDTH
      const placed = Number.isFinite(floating.x) && Number.isFinite(floating.y) && viewport ? clampFloatPlacement({ x: floating.x, y: floating.y, width: cardWidth, height: floatBox.height, viewport, scale: floatBox.scale }) : null
      const position = placed ? { left: placed.x, top: placed.y, right: 'auto', bottom: 'auto' } : {}
      // 球位: 贴边锚点按屏幕两边算, 拖过的球按绝对球心; 宽高取测得值, 换价格位数也不会压到边外。
      // 还没量到球的宽度时先占位不显示: 拿卡片宽度当球宽会让球在第一帧贴错位置再跳回来
      const ballMeasured = floatBox.shape === 'mini'
      const ballAt = collapsed ? ballPlacement({ ball: floating.ball, anchor: floating.ballAnchor, width: floatBox.width, viewport }) : null
      const ballPlaced = ballAt && Number.isFinite(ballAt.y) ? clampFloatPlacement({ x: ballAt.x, y: ballAt.y, width: floatBox.width, height: floatBox.height, viewport, scale: floatBox.scale }) : null
      const ballPosition = ballPlaced ? { left: ballPlaced.x, top: ballPlaced.y, right: 'auto', bottom: 'auto' } : {}
      const ballStyle = ballMeasured ? ballPosition : { ...ballPosition, visibility: 'hidden' }
      // 缩小: 球贴哪条边由卡片离屏幕两侧的距离决定, 两侧都不贴就落在缩小按钮的位置
      const collapseNow = event => {
        setPicker(false)
        const card = floatRef.current?.getBoundingClientRect()
        const button = event?.currentTarget?.getBoundingClientRect?.()
        if (!viewport || !card) { update({ collapsed: true }); return }
        const scale = visualScaleOf(floatRef.current) || 1
        const left = card.left / scale, right = card.right / scale
        const anchor = left < FLOAT_EDGE_SNAP ? 'left' : viewport.width - right < FLOAT_EDGE_SNAP ? 'right' : null
        const centerX = button ? (button.left + button.width / 2) / scale : right
        const centerY = button ? (button.top + button.height / 2) / scale : card.top / scale + FLOAT_BALL_HEIGHT / 2
        // 球顶落到标题行中点: 贴边与按钮两种落点的竖直位置一致, 缩小不会有第二次跳动
        const y = Math.min(Math.max(FLOAT_MARGIN, centerY - FLOAT_BALL_HEIGHT / 2), Math.max(FLOAT_MARGIN, viewport.height - FLOAT_BALL_HEIGHT - FLOAT_MARGIN))
        update({ collapsed: true, ballAnchor: anchor, ball: { x: centerX, y } })
      }
      const step = delta => {
        const at = picked.indexOf(securityId)
        const next = picked[(at + delta + picked.length) % picked.length]
        if (next && next !== securityId) update({ securityId: next })
      }
      const current = items[securityId]
      const candles = trendData?.candles
      const error = trendData?.error || quoteError
      // 卡片上的更新时间: 停在旧价上而不显示时刻, 是"看着像实时"的唯一来源。
      // 列表取全部勾选里最旧的一份——有一只停更就有一只价格不能信; 图形模式认图上最后一根的时间
      const stampIds = (collapsed || mode === 'kline') && securityId ? [securityId] : picked
      const quotes = stampIds.map(quoteOf)
      const lastBar = collapsed ? null : candles?.at(-1)
      const { stamp, stale, unknown } = floatFreshness({
        mode, quoteTimes: quotes.some(Boolean) ? quotes.map(priceTimeOf) : [],
        liveQuoteTimes: quotes.filter(quote => !QUIET_STATES.has(quote?.sessionState)).map(priceTimeOf),
        hasTrend: lastBar?.close != null, trendAt: timestampOf(lastBar?.at),
        quiet: QUIET_STATES.has(quoteOf(securityId)?.sessionState), now: Date.now(), refreshSeconds: floatRefresh,
      })
      // 图形模式的读数: 分时有数据就用图上最后一根, 没有就退回报价行的现价与昨收——
      // 上游断开时不该连价格都显示破折号, 那也是"体验太差"的一部分
      const readout = floatReadout({ candles, trendData, quote: quoteOf(securityId) })
      const last = readout.last
      const base = readout.base
      const pct = Number.isFinite(last) && Number.isFinite(base) && base ? (last - base) / base * 100 : null
      const showRowTip = (id, event) => {
        // 行提示走公共悬浮组件(common-tools Tooltip):portal 到 body, 不受列表 overflow 裁剪;
        // 组件自己按视口夹取与换侧, 不再预估高度
        const rect = event.currentTarget.getBoundingClientRect()
        setRowTip({ id, anchor: { kind: 'rect', left: rect.left, top: rect.top, width: rect.width, height: rect.height } })
      }
      const greenUp = state.data?.control?.preferences?.colorMode === 'green-up' ? ' ssb-green-up' : ''
      // 勾选写入一律按自选顺序重排, 否则反复勾选会把 ids 变成点击次序, 列表顺序会跳
      const setPicked = ids => { const set = new Set(ids); update({ ids: order.filter(id => set.has(id)) }) }
      // 球面只认报价: 图形停拍后分时最后一根会停在旧值, 把它当"最新价"是错的
      const ballQuote = quoteOf(securityId)
      const ballLast = finiteOr(ballQuote?.last)
      const ballBase = finiteOr(ballQuote?.previousClose ?? trendData?.preClose)
      const ballPct = Number.isFinite(ballLast) && Number.isFinite(ballBase) && ballBase
        ? (ballLast - ballBase) / ballBase * 100
        : (Number.isFinite(finiteOr(ballQuote?.changePct)) ? finiteOr(ballQuote?.changePct) : null)
      // 行悬停卡片与球的卡片同形: 抬头、现价与涨跌幅、行情明细; 两者都从报价取数
      const tipItem = rowTip ? items[rowTip.id] : null
      const tipQuote = tipItem ? quoteOf(tipItem.id) : null
      const tipPct = tipQuote?.last == null || tipQuote?.previousClose == null ? finiteOr(tipQuote?.changePct) : ratioPctOf(tipQuote.last, tipQuote.previousClose)
      // 缩小形态: 只留当前标的的现价与涨跌幅; 展开回到球现在的位置, 而不是缩小前的旧坐标。
      // 悬停卡片与列表行同源, 缩小后仍能读到今高/今低/昨收与成本盈亏
      if (collapsed) return h(FloatMini, { elementRef: floatRef, drag, greenUp, alerting, style: { ...ballStyle, '--ssb-float-fs': String(floatFont) }, current, last: ballLast, pct: ballPct, stale, unknown, error,
        tip: ballTip, tipLines: securityId ? quoteTipLines({ quote: ballQuote, marks: items[securityId]?.marks, scale: items[securityId]?.priceScale, rolling: !!state.data?.markets?.[items[securityId]?.exchange]?.continuous }) : [],
        onTip: setBallTip, onLeave: () => setBallTip(null),
        onExpand: () => { setBallTip(null); update(ballPlaced ? { collapsed: false, x: ballPlaced.x, y: ballPlaced.y, ball: null, ballAnchor: null } : { collapsed: false }) } })
      return h('div', { ref: floatRef, className: `ssb-float${greenUp}${alerting ? ' ssb-float-alerting' : ''}`, role: 'complementary', 'aria-label': '悬浮盯盘', style: { ...position, '--ssb-float-fs': String(floatFont) }, onPointerDown: drag.onPointerDown, onPointerMove: drag.onPointerMove, onPointerUp: drag.onPointerUp, onPointerCancel: drag.onPointerUp },
        React.createElement('style', { 'data-plugin': '@mzzsfy/dsh-stock-assistant', dangerouslySetInnerHTML: { __html: CSS } }),
        prefError ? h('div', { className: 'ssb-banner ssb-error', role: 'alert', style: { margin: '0 12px' } }, prefError, h(Button, { onClick: clearPrefError }, '关闭')) : null,
        h(FloatHeader, { mode, picker, current, picked, onMode: next => update({ mode: next }), onPicker: setPicker, onClose: () => update({ open: false }), onCollapse: collapseNow }),
        picker
          ? h(FloatPicker, { order, items, picked, onPicked: setPicked, onDone: () => setPicker(false) })
          : mode === 'list'
            ? h(FloatList, { picked, items, securityId, entryOf, onPick: id => update({ securityId: id }), onOpen: id => update({ mode: 'kline', securityId: id }), onTip: showRowTip, onLeave: () => setRowTip(null), onScroll: () => setRowTip(null) })
            : !current ? h('p', { className: 'ssb-muted' }, '未选择标的') : h(FloatChart, { securityId, current, candles, preClose: base, error, last, pct, offline: trendData?.offline }),
        h(FloatFoot, {
          mode, securityId, picked, current, stamp, stale, unknown, alertOn, jumpOn, error, liveOn: floating.live !== false, paused: state.paused, refresh: floatRefresh,
          onBell: () => { const next = !alertOn; alertStates.current = {}; setAlert({ on: next }); if (next) requestAlertPermission() },
          onJump: () => { const next = !jumpOn; jumpDetectors.current.clear(); jumpFeeds.current.clear(); setJump({ on: next }); if (next) requestAlertPermission() },
          onLive: () => {
            if (!picked.length) return
            // 错误态下的按钮就是重试: 重新拉报价, 图形模式同时重校准分时
            if (error) {
              update({ live: true })
              setRetryTick(n => n + 1)
              if (mode === 'kline' && securityId && trendData?.error && trendConsumer.current) runtime.retryTrend(securityId, trendConsumer.current.signal)
              return
            }
            const liveOn = floating.live !== false
            update({ live: !liveOn })
            tools.toast?.show(liveOn ? '已暂停自动刷新，价格不会自己更新' : '已恢复自动刷新')
          },
          onDetail: () => { if (securityId) runtime.openDetail(securityId) },
          onStep: step,
        }),
        tipItem ? h(tools.Tooltip, { anchor: rowTip.anchor },
          h('div', { className: `ssb-row-tip${greenUp}` },
            // 代号只在这里出现: 列表行不占宽度, 要看编号时把指针停在行上
            h('div', { className: 'ssb-row-tip-head' }, displayNameOf(tipItem), ' ', h('span', { className: 'ssb-row-tip-code' }, tipItem.code)),
            // 现价与涨跌幅按涨跌取色: 卡片与行内读数同色, 缩小成球时卡片也不掉层次
            h('div', { className: `ssb-row-tip-quote ssb-number${toneClass(tipPct)}` },
              h('span', null, priceTextOf(tipQuote?.last, tipItem.priceScale)),
              h('span', null, Number.isFinite(tipPct) ? `${signed(tipPct.toFixed(2))}%` : '—')),
            ...quoteTipLines({ quote: tipQuote, marks: tipItem.marks, scale: tipItem.priceScale, rolling: !!state.data?.markets?.[tipItem.exchange]?.continuous }).map((row, index) => h('div', { key: index, className: row.tone || undefined }, row.text)),
            h('div', { className: 'ssb-row-tip-hint' }, '双击查看详情'))) : null)
    }
    // 快讯: 7x24 财经资讯, 与证券无关, 所以是独立视图而不是某只票的附属信息。
    // 时间按本地时区显示到分钟, 重要条目只加粗不换色: 颜色槽位在这里没有语义
    function InfoView({ runtime, state }) {
      const { view } = state
      const feed = state.info
      const atText = at => {
        if (!Number.isFinite(at)) return ''
        const date = new Date(at * 1000)
        return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
      }
      const refresh = () => runtime.loadInfo(null)
      // 进页面就拉一次: 只留手动刷新按钮等于把"没有资讯"做成了默认状态
      React.useEffect(() => { if (!feed) refresh() }, [])
      const items = feed?.items || []
      return h('section', { className: 'ssb-info-view' },
        h('div', { className: 'ssb-panel-head' }, h('h2', null, '快讯'),
          h('div', { className: 'ssb-toolbar' },
            h(Button, { disabled: state.busy.write || view.infoFetching, onClick: quiet(refresh) }, view.infoFetching ? '刷新中…' : '刷新'),
            h(Button, { onClick: () => runtime.updateView({ view: 'list' }) }, '返回自选'))),
        h('div', { className: 'ssb-panel-body' },
          feed?.error ? h('p', { className: 'ssb-form-error', role: 'alert' }, feed.error) : null,
          !feed && view.infoFetching ? h('p', { className: 'ssb-muted' }, '正在获取快讯…') : null,
          !feed && !view.infoFetching && !feed?.error ? h('p', { className: 'ssb-muted' }, '点击「刷新」获取最新快讯。') : null,
          items.length ? h('ul', { className: 'ssb-info-list', 'aria-label': '财经快讯' }, ...items.map(item => h('li', { key: item.id, className: `ssb-info-row${item.important ? ' ssb-info-important' : ''}` },
            h('span', { className: 'ssb-info-time ssb-number' }, atText(item.at)),
            h('div', { className: 'ssb-info-body' },
              h('p', { className: 'ssb-info-title' }, item.title),
              item.digest ? h('p', { className: 'ssb-muted ssb-small' }, item.digest) : null),
            // 外链必须带 noopener: 外部页面拿不到本页 window, 否则可反向控制面板
            item.url ? h('a', { className: 'ssb-info-link', href: item.url, target: '_blank', rel: 'noopener noreferrer' }, '原文') : null))) : null,
          feed && !items.length ? h('p', { className: 'ssb-muted' }, '暂无新快讯。') : null))
    }
    // 板块只覆盖沪深: 其他市场没有免凭据来源, 这里不列出来, 免得给用户一个必然空的入口
    // 云图站自己有 A 股/港股/ETF/可转债的切换, 面板不再重复摆一套市场按钮
    const FLOW_CLOUD_URL = 'https://beta.dapanyuntu.com/?u=cn'
    const pctTextOf = value => Number.isFinite(value) ? `${signed(value.toFixed(2))}%` : '—'
    // 面积口径: 成分股数不是"规模", 成交额才是。让用户自己选看哪个维度
    // 云图交给专门的站点: 板块归档、面积口径、缩放平移、悬浮检视器都是别人做得很成熟的东西,
    // 自己从零画一张只会得到一张看得见但读不懂的图。这里只负责把站内地址摆进面板
    // 面板很矮时也得留出能看图的下限, 否则云图被压成一条缝
    const FLOW_MIN_H = 420

    function FlowView() {
      // 市场切换交给站内页面自己做: 它左侧就有 A 股/港股/ETF/可转债, 面板再摆一套是重复
      return h('section', { className: 'ssb-flow-view', style: { '--ssb-flow-min-h': `${FLOW_MIN_H}px` } },
        h('div', { className: 'ssb-flow-embed' },
          h('iframe', {
            className: 'ssb-flow-frame',
            src: FLOW_CLOUD_URL,
            title: '板块云图',
            loading: 'lazy',
            referrerPolicy: 'no-referrer',
            allow: 'fullscreen',
          })),
        h('div', { className: 'ssb-flow-foot' },
          h('span', { className: 'ssb-muted' }, '数据与图形来自大盘云图（dapanyuntu.com）'),
          h('a', { className: 'ssb-flow-open', href: FLOW_CLOUD_URL, target: '_blank', rel: 'noreferrer noopener' }, '新窗口打开')))
    }
    function BrowseView({ runtime, state }) {
      const { view, busy, data } = state
      const rows = view.browseRows
      const overview = view.browseOverview
      const index = overview?.market === view.browseMarket && overview?.epoch === data?.serverEpoch && overview?.revision === data?.routingRevision ? overview?.data : null
      return h('section', { className: 'ssb-search-view' },
        h('div', { className: 'ssb-panel-head' }, h('h2', null, '浏览市场'), h('div', { className: 'ssb-toolbar' }, h(Button, { onClick: () => runtime.updateView({ view: 'list' }) }, '返回自选'))),
        h('div', { className: 'ssb-toolbar', style: { padding: '12px 16px 0' } }, ...Object.keys(BROWSE_MARKETS).filter(market => (data?.control?.routes || []).some(r => r.capability === 'catalog' && r.market === market)).map(market => h(Button, { key: market, primary: (view.browseMarket || 'XSHG') === market, disabled: busy.browse && view.browseMarket === market, onClick: quiet(() => runtime.loadBrowse(market, 0)) }, BROWSE_MARKETS[market]))),
        index ? (() => {
          const ov = index, change = finiteOr(ov.change)
          const tone = toneClass(change)
          // 保留来源给的位数, 只补正负号; 缺失时给破折号而不是把 null 当 0
          const fmt = raw => { if (raw == null || raw === '') return '—'; const n = Number(raw); return Number.isFinite(n) ? `${n >= 0 ? '+' : ''}${raw}` : '—' }
          return h('div', { className: 'ssb-banner ssb-banner-ok', style: { margin: '12px 16px 0' } }, `${ov.name} ${ov.last ?? '—'}`, h('span', { className: `ssb-number${tone}` }, `${fmt(ov.change)}（${fmt(ov.changePct)}%）`), h('span', { className: 'ssb-muted' }, `${ov.source} · ${ov.delayKind === 'unknown' ? '延迟未知' : delayText(ov)}`))
        })() : null,
        // 失败横幅只在"没在重试"时出现: 重试期间有独立的进度文案会带上失败原因,
        // 两条一起出现会让用户看到两个说法, 而横幅上的"重试同步"在同步中本就点不动
        view.browseSyncError && !view.browseSyncing ? h('div', { className: 'ssb-banner', role: 'alert' },
          h('span', null, `目录同步失败：${view.browseSyncError.message || view.browseSyncError.code || '未知原因'}`),
          h(Button, { disabled: busy.sync, onClick: quiet(() => runtime.sync(view.browseMarket)) }, '重试同步'),
          h(Button, { onClick: () => runtime.updateView({ view: 'list', overlay: 'settings' }) }, '前往设置')) : null,
        !rows?.length ? busy.browse ? h('div', { className: 'ssb-empty', role: 'status' }, '加载市场目录…') : view.browseSyncError && !view.browseSyncing ? null :
          h('div', { className: 'ssb-empty', role: 'status' }, view.browseSyncing
            // 重试期间也要把上次失败说出来: 只说"同步中"会让来源不可达看起来像在正常等待
            ? h('p', null, view.browseSyncError
              ? `目录同步中，但上次失败：${view.browseSyncError.message || view.browseSyncError.code || '未知原因'}`
              : '目录首次同步中，稍候即可看到列表。')
            : view.browseComplete ? h('p', null, '目录已同步，本页暂无证券。')
            : h(React.Fragment, null, h('p', null, '该市场目录未同步。可直接搜索添加自选，或同步目录后浏览。'), h(Button, { primary: true, onClick: () => runtime.updateView({ view: 'list', overlay: 'settings' }) }, '前往设置'), h(Button, { disabled: busy.sync, onClick: quiet(() => runtime.sync(view.browseMarket)) }, '同步当前市场目录'))) :
          h('div', { className: 'ssb-results', role: 'list', 'aria-label': '市场证券列表' }, ...rows.map(item => {
            const added = !!data?.control?.watchlist?.items?.[item.id]
            return h('div', { className: 'ssb-candidate', role: 'listitem', key: item.id }, h('button', { type: 'button', className: 'ssb-stock-name', onClick: () => { runtime.updateView({ detailId: item.id, view: view.view, overlay: 'detail', browsePeek: { ...(view.browsePeek || {}), [item.id]: item } }); runtime.refresh([{ id: item.id, exchange: item.exchange, code: item.code, officialName: item.officialName, priceScale: item.priceScale }]).catch(() => {}) } }, h('strong', null, item.officialName), h('span', { className: 'ssb-muted' }, speciesBadge(item), `${MARKET_LABEL[item.exchange] || item.exchange} ${item.code}`)), h(Button, { disabled: added || busy.write, onClick: quiet(() => runtime.mutate('add', { securityId: item.id })) }, added ? '已在自选' : '加自选'))
          })),
        rows?.length || view.browseOffset > 0 ? h('div', { className: 'ssb-toolbar', style: { padding: '0 16px 12px' } }, h('span', { className: 'ssb-muted', role: 'status' }, (() => {
              const progress = view.browseSyncing && view.browseProgress
              const status = progress ? `已载入 ${progress.loaded}${progress.total == null ? '' : ` / ${progress.total}`} 只（同步中）` : `共 ${view.browseTotal} 只${view.browseSyncing ? '（目录同步中）' : ''}`
              return view.browseStale ? `${status} · 显示旧目录` : status
            })()), h(Button, { disabled: !view.browseOffset || busy.browse, onClick: quiet(() => runtime.loadBrowse(view.browseMarket, Math.max(0, view.browseOffset - BROWSE_PAGE))) }, '上一页'), h(Button, { disabled: view.browseOffset + BROWSE_PAGE >= view.browseTotal || busy.browse, onClick: quiet(() => runtime.loadBrowse(view.browseMarket, view.browseOffset + BROWSE_PAGE)) }, '下一页')) : null)
    }
    function SearchView({ runtime, state }) {
      const { view, candidates, data } = state
      function choose(item) { runtime.updateView({ selectedId: item.id }) }
      const visible = view.searchMarket && view.searchMarket !== 'all' ? candidates.filter(c => c.exchange === view.searchMarket) : candidates
      return h('section', { className: 'ssb-search-view' },
        h('div', { className: 'ssb-panel-head' }, h('h2', null, '添加自选'), h('div', { className: 'ssb-toolbar' }, h(Button, { onClick: () => runtime.updateView({ view: 'list' }) }, '返回自选'))),
        h('div', { className: 'ssb-panel-body' },
          h('div', { className: 'ssb-form-row' },
            h('div', { className: 'ssb-field' }, h('span', null, '市场'), h(Select, { value: view.searchMarket || 'all', label: '市场', options: [['all', '全部'], ['XSHG', '沪A股'], ['XSHE', '深A股'], ['XHKG', '港股'], ['XNAS', '美股(NASDAQ)'], ['XNYS', '美股(NYSE)'], ['XJPX', '日经'], ['XKRX', '韩证'], ['XLON', '伦敦'], ['BINANCE', '币安(USDT)'], ['LBANK', 'LBank(USDT)'], ['OTHER', '其他(汇率/贵金属)']].map(([value, label]) => ({ value, label })), onChange: value => runtime.updateView({ searchMarket: value }) })),
            h('label', { className: 'ssb-search-label' }, '搜索名称、代码或拼音首字母', h('input', { type: 'search', autoFocus: true, value: view.query, placeholder: '例如 600519、茅台、腾讯、AAPL', onChange: e => runtime.search(e.target.value), onCompositionStart: () => runtime.composition(true), onCompositionEnd: () => runtime.composition(false), onKeyDown: e => {
          if (e.nativeEvent?.isComposing || state.composing) return
          const at = visible.findIndex(c => c.id === view.selectedId)
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const index = e.key === 'ArrowDown' ? Math.min(visible.length - 1, at + 1) : Math.max(0, at - 1); if (visible[index]) choose(visible[index]) }
          if (e.key === 'Escape') runtime.updateView({ view: 'list' })
        } }))),
        h('div', { role: 'listbox', 'aria-label': '证券搜索结果', className: 'ssb-results' }, ...visible.map(item => h('div', { role: 'option', 'aria-selected': view.selectedId === item.id, key: item.id, className: `ssb-candidate${view.selectedId === item.id ? ' ssb-selected' : ''}`, onClick: () => choose(item) }, h('button', { type: 'button', className: 'ssb-peek', onClick: e => { e.stopPropagation(); runtime.updateView({ detailId: item.id, view: view.view, overlay: 'detail', browsePeek: { ...(view.browsePeek || {}), [item.id]: item } }); runtime.refresh([{ id: item.id, exchange: item.exchange, code: item.code, officialName: item.officialName, priceScale: item.priceScale }]).catch(() => {}) } }, h('strong', null, item.officialName), h('span', { className: 'ssb-muted' }, speciesBadge(item), `${MARKET_LABEL[item.exchange] || item.exchange} ${item.code}${item.currency ? ` · ${item.currency}` : ''}`)), h(Button, { disabled: !!data?.control?.watchlist?.items?.[item.id] || state.busy.write, onClick: quiet(() => runtime.mutate('add', { securityId: item.id })) }, data?.control?.watchlist?.items?.[item.id] ? '已在自选' : '加自选')))),
        !visible.length ? h('p', { className: 'ssb-muted', style: { margin: 0 } }, view.query ? '暂无匹配。目录未同步时，请先到设置配置并同步目录。' : '输入关键词开始搜索，例如代码、名称或拼音首字母。') : null,
        state.errorCode === 'CATALOG_NOT_READY' ? h('div', { className: 'ssb-banner', style: { margin: 0 } }, '目录未就绪。可以直接浏览市场添加自选。', h(Button, { onClick: () => runtime.updateView({ view: 'browse' }) }, '前往浏览市场')) : null,
        h('div', { className: 'ssb-toolbar', style: { margin: 0 } }, h(Button, { primary: true, disabled: !view.selectedId || !!data?.control?.watchlist?.items?.[view.selectedId] || state.busy.write, onClick: quiet(async () => { await runtime.mutate('add', { securityId: view.selectedId }); runtime.updateView({ view: 'list', selectedId: null }) }) }, data?.control?.watchlist?.items?.[view.selectedId] ? '已在自选' : '确认添加'))))
    }
    const defaultProvider = (id, adapterId = 'tushare') => ({ id, adapterId, enabled: true, credentialRef: adapterId === 'tushare' ? 'DSH_STOCK_TUSHARE_TOKEN' : null, quotaGroup: adapterId + '-account', budget: { requestsPerMinute: adapterId === 'tushare' ? null : 60, dailyRequestLimit: null, billingUnit: 'request', symbolCreditsPerMinute: null, capabilityLimits: {} } })
    // 密钥输入: 值直接写宿主的凭据存储, 不进配置草稿, 也不回显。保存后重新拉一次快照让"已配置"状态跟上
    function CredentialField({ runtime, configuration, refName, present, label = '密钥' }) {
      const [value, setValue] = React.useState(''), [busy, setBusy] = React.useState(false), [notice, setNotice] = React.useState('')
      const submit = async next => {
        if (busy) return
        setBusy(true); setNotice('')
        try {
          // 引用名可能刚在草稿里改过: 由 runtime 先落配置再写凭据, 顺序与用户填写顺序一致
          const outcome = await runtime.saveCredential({ ref: refName, value: next, ...configuration })
          if (!outcome) { setNotice('已有凭据操作在进行，本次未提交。'); return }
          setValue('')
          const message = next === null ? '已清除面板保存的凭据' : '已保存'
          setNotice(outcome.configurationSaved ? `${message}（数据源配置已同步落盘）` : message)
        } catch (e) {
          if (e.code === 'WRITE_UNCONFIRMED') { setValue(''); setNotice('') }
          else setNotice(e.message || '保存失败')
        }
        finally { setBusy(false) }
      }
      return h('div', { className: 'ssb-credential', style: { gridColumn: '1 / -1' } },
        h('label', { className: 'ssb-field' }, h('span', null, present ? `${label}（已配置，留空表示不修改）` : `${label}（未配置）`),
          h('input', { type: 'password', value, autoComplete: 'new-password', spellCheck: false, placeholder: present ? '留空则不修改' : '粘贴密钥后保存', onChange: e => setValue(e.target.value) })),
        h('div', { className: 'ssb-credential-actions' },
          h(Button, { disabled: busy || !value.trim(), onClick: () => submit(value.trim()) }, '保存密钥'),
          present ? h(Button, { disabled: busy, onClick: () => submit(null) }, '清除') : null,
          notice ? h('span', { className: 'ssb-muted', role: 'status' }, notice) : null))
    }
    const routeFor = (market, capability, instance, markets = null) => ({ id: `${market.toLowerCase()}-${capability}`, capability, market, instrument: instrumentOf(market, markets), primaryInstanceId: instance, fallbackInstanceIds: [], failoverMode: 'off', maxDelaySeconds: null, acceptUnknownDelay: true })
    // 数据源保存只提交仍被启用实例引用的路由: 禁用/移除实例后, 旧路由里的主/备引用必须同步剪掉,
    // 否则服务端按 INVALID_ROUTE 拒绝整次保存(用户看到的是"保存数据源"永远失败)
    function routesForProviders(routes, providers) {
      // 快照未就绪(测试桩/半截 data)时没有判据, 原样返回而不是把路由清空
      if (!Array.isArray(providers)) return routes || []
      const enabled = new Set(providers.filter(p => p.enabled).map(p => p.id))
      return routes.flatMap(route => {
        if (!enabled.has(route.primaryInstanceId)) return []
        const fallbackInstanceIds = route.fallbackInstanceIds.filter(id => enabled.has(id))
        return [{ ...route, fallbackInstanceIds, failoverMode: fallbackInstanceIds.length ? route.failoverMode : 'off' }]
      })
    }
    // 适配器能力矩阵是路由合法性的判据: 换适配器后旧路由可能引用新适配器不支持的能力/市场,
    // 服务端校验会整次 422(用户看到的是"保存数据源永远失败")。切换入口即时剪枝, 保存载荷再兜底一次。
    function routesForAdapter(routes, provider, adapters) {
      const adapter = (adapters || []).find(a => a.adapterId === provider.adapterId)
      // 能力矩阵缺失(旧宿主/测试桩)时不剪枝: 没有判据的删除比保留更危险
      if (!adapter || !Array.isArray(adapter.capabilities) || !Array.isArray(adapter.markets)) return routes
      const supports = route => adapter.capabilities.includes(route.capability) && adapter.markets.includes(route.market)
      return routes.flatMap(route => {
        if (route.primaryInstanceId === provider.id) return supports(route) ? [route] : []
        if (!route.fallbackInstanceIds.includes(provider.id) || supports(route)) return [route]
        const fallbackInstanceIds = route.fallbackInstanceIds.filter(id => id !== provider.id)
        return [{ ...route, fallbackInstanceIds, failoverMode: fallbackInstanceIds.length ? route.failoverMode : 'off' }]
      })
    }
    function routesForAdapters(routes, providers, adapters) {
      return (providers || []).reduce((current, provider) => routesForAdapter(current, provider, adapters), routes || [])
    }
    // 数据源页的交互模型: 启用开关关闭/适配器切换都即时剪枝草稿路由; 保存时再以当前草稿兜底计算一次
    function providerChangeDraft(draft, id, patch, adapters = []) {
      const providers = draft.providers.map(p => p.id === id ? { ...p, ...patch } : p)
      const changed = providers.find(p => p.id === id)
      let routes = patch.adapterId === undefined ? draft.routes : routesForAdapter(draft.routes, changed, adapters)
      if (patch.enabled === false) routes = routesForProviders(routes, providers)
      return { providers, routes }
    }
    // 两个页签的保存语义不同: 数据源页只落实例(路由以已保存配置为基数做合法性剪枝),
    // 市场与能力页才提交草稿路由。两个页签都提交草稿 providers, 否则路由页新加实例的路由会被当孤儿剪掉。
    function settingsSavePayload(tab, draft, saved, adapters = []) {
      const providers = draft.providers
      // 已保存路由未知(测试桩/半截 data)时退回草稿: 没有判据的保存不清空路由
      const baseRoutes = tab === 'sources' ? saved?.routes ?? draft.routes : draft.routes
      return { providers, routes: routesForProviders(routesForAdapters(baseRoutes, providers, adapters), providers) }
    }
    function SettingsView({ runtime, state }) {
      const saved = state.data.control
      const draft = draftForView(state.view.settingsDraft, state.data)
      const conflict = draftConflict(draft, state.data)
      const configuration = { providers: draft.providers, routes: draft.routes }
      function change(next, invalidate = true) { runtime.updateView({ settingsDraft: { ...draft, ...next, ...(invalidate ? { dirty: true, checkResults: [], probes: {} } : {}) } }) }
      const discard = () => {
        if (state.errorCode === 'REVISION_CONFLICT' && ['configuration', 'credential'].includes(state.errorKey)) runtime.clearError()
        runtime.updateView({ settingsDraft: null })
      }
      const providerChange = (id, patch) => change(providerChangeDraft(draft, id, patch, adapters))
      const field = (label, value, onChange, props = {}) => h('label', { className: 'ssb-field' }, h('span', null, label), h('input', { value: value ?? '', onChange: e => onChange(e.target.value), ...props }))
      const CAP_LABEL = { quotes: '报价', catalog: '证券目录', search: '远程搜索', calendar: '交易日历', kline: 'K线', trend: '分时', flow: '行业板块' }
      const tab = draft.tab || 'sources'
      const TABS = [['sources', '数据源'], ['routes', '市场与能力'], ['display', '显示偏好'], ['other', '其他']]
      const adapters = state.data.adapters || []
      const providersOnly = settingsSavePayload('sources', draft, saved, adapters)
      const routesOnly = settingsSavePayload('routes', draft, saved, adapters)
      const providerCards = draft.providers.map(p => {
        const adapter = state.data.adapters.find(a => a.adapterId === p.adapterId)
        const status = state.data.providerStatus?.find(s => s.id === p.id)
        const openSource = adapter?.credential === 'none'
        const expanded = (draft.expandedProvider || '') === p.id
        // 该实例实际承担的能力与市场(摘要用, 让「这个源在干什么」一眼可见)
        const owned = draft.routes.filter(r => r.primaryInstanceId === p.id || r.fallbackInstanceIds.includes(p.id))
        const asPrimary = draft.routes.filter(r => r.primaryInstanceId === p.id)
        const asBackup = draft.routes.filter(r => r.fallbackInstanceIds.includes(p.id))
        const capsText = [...new Set(owned.map(r => CAP_LABEL[r.capability]))].join('/') || '未分配'
        const marketsText = new Set(owned.map(r => r.market)).size
        // 主源与备源分开计数: 只当备源的实例不该显示成「0 条路由」, 那读起来像没在用
        const scopeText = [asPrimary.length ? `${asPrimary.length} 主源` : '', asBackup.length ? `${asBackup.length} 备源` : ''].filter(Boolean).join(' · ') || '未分配'
        const toggle = () => change({ expandedProvider: expanded ? '' : p.id }, false)
        return h('div', { className: 'ssb-provider', key: p.id },
          h('button', { className: 'ssb-provider-toggle', 'aria-expanded': expanded, disabled: state.busy.configuration, onClick: toggle, title: adapter?.description || '' },
            h('span', { className: `ssb-dot${p.enabled ? '' : ' ssb-dot-idle'}` }),
            h('span', { className: 'ssb-provider-id' }, p.id),
            h('span', { className: 'ssb-provider-adapter-name ssb-muted' }, p.adapterId),
            h('span', { className: 'ssb-provider-scope' }, `${scopeText} · ${marketsText} 市场 · ${capsText}`),
            h('span', { className: 'ssb-muted ssb-provider-kind' }, openSource ? '公开来源' : status?.credentialPresent ? '凭据已就绪' : '待配置凭据'),
            h('span', { className: 'ssb-provider-edit' }, expanded ? '收起' : '配置')),
          adapter?.description ? h('p', { className: 'ssb-provider-desc ssb-muted' }, adapter.description) : null,
          expanded ? h('div', { className: 'ssb-provider-body', disabled: state.busy.configuration },
            h('div', { className: 'ssb-provider-head' },
              h('div', { className: 'ssb-field ssb-provider-adapter' }, h('span', null, '适配器'), h(Select, { value: p.adapterId, label: '适配器', options: state.data.adapters.map(a => ({ value: a.adapterId, label: a.adapterId + (a.credential === 'none' ? '（免凭据）' : '') })), onChange: adapterId => { const descriptor = state.data.adapters.find(a => a.adapterId === adapterId); providerChange(p.id, { adapterId, credentialRef: descriptor?.credential === 'none' ? null : descriptor?.credential || null, quotaGroup: adapterId + '-account', budget: descriptor?.credential === 'none' && p.budget.requestsPerMinute === null ? { ...p.budget, requestsPerMinute: 60 } : p.budget }) } })),
              h('div', { className: 'ssb-provider-switches' },
                h(Toggle, { label: '启用', checked: p.enabled, onChange: value => providerChange(p.id, { enabled: value }) }),
                h(Button, { danger: true, onClick: () => { const providers = draft.providers.filter(other => other.id !== p.id); change({ providers, routes: routesForProviders(draft.routes, providers) }) } }, '移除'))),
            h('div', { className: 'ssb-provider-advanced-open' },
              h('div', { className: 'ssb-form-grid' },
                openSource ? h('span', { className: 'ssb-muted', style: { gridColumn: '1 / -1' } }, '公开来源，无需凭据') : field('密钥引用名', p.credentialRef, value => providerChange(p.id, { credentialRef: value }), { autoComplete: 'off', spellCheck: false }),
                field('共享额度组（同账号保持一致）', p.quotaGroup, value => providerChange(p.id, { quotaGroup: value })),
                openSource || !p.credentialRef ? null : h(CredentialField, { key: 'cred-' + p.id, runtime, configuration: providersOnly, refName: p.credentialRef, present: status?.credentialPresent }),
                field('每分钟请求上限（留空仅允许探针）', p.budget.requestsPerMinute, value => providerChange(p.id, { budget: { ...p.budget, requestsPerMinute: value ? Number(value) : null } }), { type: 'number', min: 1 }),
                field('每日请求上限（留空无限制）', p.budget.dailyRequestLimit, value => providerChange(p.id, { budget: { ...p.budget, dailyRequestLimit: value ? Number(value) : null } }), { type: 'number', min: 1 }),
                h('div', { className: 'ssb-field' }, h('span', null, '计费单位'), h(Select, { value: p.budget.billingUnit, label: '计费单位', options: [{ value: 'request', label: '请求' }, { value: 'symbol', label: '证券' }], onChange: value => providerChange(p.id, { budget: { ...p.budget, billingUnit: value } }) })),
                p.budget.billingUnit === 'symbol' ? field('每分钟证券额度', p.budget.symbolCreditsPerMinute, value => providerChange(p.id, { budget: { ...p.budget, symbolCreditsPerMinute: value ? Number(value) : null } }), { type: 'number', min: 1 }) : null,
                ...['quotes', 'kline', 'catalog', 'search', 'calendar', 'trend'].map(cap => field(`${({ quotes: '报价', kline: 'K线', catalog: '目录', search: '搜索', calendar: '日历', trend: '分时' })[cap]}每分钟上限`, p.budget.capabilityLimits[cap] ?? '', value => providerChange(p.id, { budget: { ...p.budget, capabilityLimits: Object.fromEntries(Object.entries({ ...p.budget.capabilityLimits, [cap]: value ? Number(value) : null }).filter(([, limit]) => limit !== null)) } }), { type: 'number', min: 1, key: cap })),
                field('代理出口（http(s)://host:port，不含账号密码）', p.proxy || '', value => providerChange(p.id, { proxy: value.trim() || undefined }), { placeholder: '留空直连', spellCheck: false }),
                field('代理凭据引用名（留空表示代理无需认证）', p.proxyCredentialRef || '', value => providerChange(p.id, { proxyCredentialRef: value.trim() || undefined }), { placeholder: '例如 DSH_STOCK_PROXY', spellCheck: false }),
                p.proxy && p.proxyCredentialRef ? h(CredentialField, { key: 'proxy-cred-' + p.id, runtime, configuration: providersOnly, refName: p.proxyCredentialRef, present: status?.proxyCredentialPresent, label: '代理凭据（用户名:密码）' }) : null,
                adapter?.endpointKeys?.length ? h('details', { key: 'ep-' + p.id, style: { gridColumn: '1 / -1' } },
                  h('summary', { className: 'ssb-muted' }, `接口反代${status?.endpointsCovered ? `（已覆盖 ${status.endpointsCovered} 项）` : ''}`),
                  h('p', { className: 'ssb-muted', style: { gridColumn: '1 / -1' } }, '自建反向代理或镜像站时替换对应地址，留空使用官方默认。路径与参数由本插件拼接，反代只需原样转发。'),
                  h('div', { className: 'ssb-form-grid' }, ...adapter.endpointKeys.map(({ key, label }) => field(label, (p.endpoints || {})[key] || '', value => { const endpoints = { ...p.endpoints }; if (value) endpoints[key] = value; else delete endpoints[key]; providerChange(p.id, { endpoints: Object.keys(endpoints).length ? endpoints : undefined }) }, { placeholder: '官方默认', spellCheck: false })))) : null,
                h('details', { key: 'obs-' + p.id, style: { gridColumn: '1 / -1' } }, h('summary', { className: 'ssb-muted' }, '运行状态'), status?.recentRequests?.length ? h('ul', { className: 'ssb-reqlog' }, ...status.recentRequests.slice(0, 5).map((r, i) => h('li', { key: i }, `${timeText(r.at)} · ${r.label} · ${r.status} · ${r.ms}ms` + 
                  // 频率两项: 限速表现为直接断开时, 只有这两项能判断是打太密还是网络差
                  + (Number.isFinite(r.perMinute) ? ` · 本分钟第 ${r.perMinute} 次` : '') + (Number.isFinite(r.gapBefore) ? ` · 距上次 ${r.gapBefore}ms` : '')))) : h('p', { className: 'ssb-muted' }, '暂无请求记录；开启上面的「记录请求日志」并保存后，行情/K线/分时请求会在此留最近 20 条轨迹。'))))) : null)
      })
      const routeRows = Object.keys(MARKET_LABEL).map(market => {
        // 能力格子只列该市场真实可配的能力: 没有源支持的能力不铺空单元格
        const offered = cap => draft.providers.some(p => p.enabled && supportsTargetOf((state.data.adapters || []).find(a => a.adapterId === p.adapterId), cap, market))
        const caps = ['catalog', 'search', 'quotes', 'kline', 'trend', ...(['XSHG', 'XSHE'].includes(market) ? ['calendar'] : [])].filter(cap => cap === 'calendar' ? ['XSHG', 'XSHE'].includes(market) : draft.routes.some(r => r.market === market && r.capability === cap) || offered(cap))
        // 板块只有沪深有来源: 与日历同样按市场放行, 否则用户无法在设置页改板块来源
        if (['XSHG', 'XSHE'].includes(market) && (draft.routes.some(r => r.market === market && r.capability === 'flow') || offered('flow'))) caps.push('flow')
        const marketRoutes = draft.routes.filter(r => r.market === market)
        const expanded = (draft.expandedMarket || '') === market
        // 摘要优先: 每个市场默认收成一行, 只暴露「用什么源、备源是谁」, 改的时候才展开下拉
        const primaries = [...new Set(marketRoutes.map(r => r.primaryInstanceId))]
        const backs = marketRoutes.filter(r => r.fallbackInstanceIds.length)
        // 能力按固定顺序呈现, 不跟随 routes 数组顺序(来源提高的顺序会变)
        const capOrder = caps.filter(cap => marketRoutes.some(r => r.capability === cap))
        const allocation = marketRoutes.map(r => `${CAP_LABEL[r.capability]}: ${r.primaryInstanceId}${r.fallbackInstanceIds.length ? `（备 ${r.fallbackInstanceIds.join(' → ')}）` : ''}`).join('\n')
        const cells = caps.map(cap => {
          const route = draft.routes.find(r => r.market === market && r.capability === cap)
          const options = [{ value: '', label: '未配置' }, ...draft.providers.filter(p => p.enabled && supportsTargetOf(state.data.adapters.find(a => a.adapterId === p.adapterId), cap, market)).map(p => ({ value: p.id, label: p.id }))]
          // 每个能力可单独探一次: 结果只做诊断展示, 不影响能否保存
          const probeKey = route ? `${route.primaryInstanceId}:${cap}:${market}` : null
          const probe = probeKey ? (draft.probes || {})[probeKey] : null
          const probing = probeKey ? (draft.probing || {})[probeKey] : false
          return h('div', { className: 'ssb-route-cell ssb-route-cell-probe', key: cap },
            h('div', { className: 'ssb-route-cell-main' }, h('span', { className: 'ssb-route-cell-label' }, CAP_LABEL[cap]), h(Select, { value: route?.primaryInstanceId || '', label: CAP_LABEL[cap], options, onChange: value => change({ routes: [...draft.routes.filter(r => r !== route), ...(value ? [routeFor(market, cap, value, state.data.markets)] : [])] }) })),
            route ? h('button', {
              className: 'ssb-probe', disabled: probing, title: '单独测这一条能力：拉一次真实数据，报告成败与耗时',
              onClick: quiet(async () => {
                runtime.updateView({ settingsDraft: { ...runtime.getSnapshot().view.settingsDraft, probing: { ...(draft.probing || {}), [probeKey]: true } } })
                try {
                  const result = await runtime.check({ providers: draft.providers, routes: [route], capabilities: [cap] })
                  const hit = result.checks.find(c => c.providerInstanceId === route.primaryInstanceId) || result.checks[0]
                  const current = runtime.getSnapshot().view.settingsDraft || draft
                  runtime.updateView({ settingsDraft: { ...current, probing: { ...(current.probing || {}), [probeKey]: false }, probes: { ...(current.probes || {}), [probeKey]: hit ? { status: hit.status, ms: hit.ms, error: hit.error } : { status: 'denied', error: { message: '未返回结果' } } } } })
                } catch (e) {
                  const current = runtime.getSnapshot().view.settingsDraft || draft
                  runtime.updateView({ settingsDraft: { ...current, probing: { ...(current.probing || {}), [probeKey]: false }, probes: { ...(current.probes || {}), [probeKey]: { status: 'denied', error: { message: e.message } } } } })
                }
              }),
            },
            probing ? '测试中' : '测试') : null,
            probe ? h('span', {
              className: `ssb-probe-result ${probe.status === 'ready' ? 'ssb-probe-ok' : 'ssb-probe-bad'}`,
              title: probe.error ? `${probe.error.code || ''} ${probe.error.message || ''}`.trim() : `耗时 ${probe.ms}ms`,
            }, probe.status === 'ready' ? `✓ ${probe.ms ?? '—'}ms` : probe.status === 'skipped' ? '未测' : '✗') : null)
        })
        // 备源与延迟只对报价/K线/分时有意义,收进行内折叠,避免市场多时铺成三屏;
        // 分时目前只有一个源, 没有第二个声明者时这一行恒为空操作, 不渲染
        const supports = (provider, cap) => supportsTargetOf((state.data.adapters || []).find(a => a.adapterId === provider.adapterId), cap, market)
        const trendSources = draft.providers.filter(p => p.enabled && supports(p, 'trend'))
        const tuned = draft.routes.filter(r => r.market === market && ((r.capability === 'quotes' || r.capability === 'kline') || (r.capability === 'trend' && trendSources.length > 1)))
        const advanced = tuned.map(route => {
          const cap = route.capability
          const updateRoute = patch => change({ routes: draft.routes.map(r => r === route ? { ...r, ...patch } : r) })
          const pickable = route.fallbackInstanceIds.length >= MAX_FALLBACKS ? [] : draft.providers.filter(p => p.enabled && supports(p, cap) && p.id !== route.primaryInstanceId && !route.fallbackInstanceIds.includes(p.id)).map(p => ({ value: p.id, label: p.id }))
          return h('div', { className: 'ssb-route-tune', key: cap },
            h('span', { className: 'ssb-route-tune-label' }, CAP_LABEL[cap]),
            h('div', { className: 'ssb-field' }, h('span', null, '备用源'),
              route.fallbackInstanceIds.length ? h('div', { className: 'ssb-tag-chips' }, ...route.fallbackInstanceIds.map((id, index) => h('span', { key: id, className: 'ssb-tag-chip' }, id,
                h('button', { type: 'button', className: 'ssb-tag-x', 'aria-label': `移除备用源 ${id}`, onClick: () => updateRoute({ fallbackInstanceIds: route.fallbackInstanceIds.filter((_, other) => other !== index), failoverMode: route.fallbackInstanceIds.length > 1 ? route.failoverMode : 'off' }) }, '×')))) : null,
              pickable.length ? h(Select, { value: '', label: '添加备用源', options: [{ value: '', label: '添加…' }, ...pickable], onChange: value => value && updateRoute({ fallbackInstanceIds: [...route.fallbackInstanceIds, value] }) }) : null),
            h(Toggle, { label: '自动切换', disabled: !route.fallbackInstanceIds.length, checked: route.failoverMode === 'network', onChange: on => updateRoute({ failoverMode: on ? 'network' : 'off' }) }),
            cap === 'quotes' ? h(Toggle, { label: '接受延迟未知', checked: route.acceptUnknownDelay, onChange: on => updateRoute({ acceptUnknownDelay: on }) }) : null,
            cap === 'quotes' ? h('label', { className: 'ssb-field ssb-route-delay' }, h('span', null, '最大延迟秒'), h('input', { type: 'number', min: 0, value: route.maxDelaySeconds ?? '', placeholder: '不限', onChange: e => updateRoute({ maxDelaySeconds: e.target.value ? Number(e.target.value) : null }) })) : null)
        })
        return h('div', { className: 'ssb-market-row', key: market },
          h('button', {
            className: 'ssb-market-toggle', 'aria-expanded': expanded, disabled: state.busy.configuration, title: allocation,
            onClick: () => change({ expandedMarket: expanded ? '' : market }, false),
          },
          h('span', { className: 'ssb-market-name' }, BROWSE_MARKETS[market] || MARKET_LABEL[market] || market),
          h('span', { className: 'ssb-market-code' }, market),
          h('span', { className: 'ssb-market-caps' }, primaries.length === 1 ? primaries[0] : primaries.length ? `${primaries.length} 个主源` : '未配置',
            h('span', { className: 'ssb-muted' }, ` · ${capOrder.length ? capOrder.map(c => CAP_LABEL[c]).join('/') : '无能力'}`)),
          h('span', { className: 'ssb-market-back' }, backs.length ? `备 ${[...new Set(backs.flatMap(r => r.fallbackInstanceIds))].join('/')}` : '无备源'),
          h('span', { className: 'ssb-market-edit' }, expanded ? '收起' : '改')),
          expanded ? h('div', { className: 'ssb-market-body' },
            h('div', { className: 'ssb-route-grid' }, ...cells),
            advanced.length ? h('div', { className: 'ssb-route-advanced' }, ...advanced) : null) : null)
      })
      const configuredMarkets = new Set(draft.routes.map(r => r.market)).size
      // 与显示无关的开关集中在这里: 显示偏好只留配色、刷新与字号, 用户找排版时不会被通知与排障选项干扰
      const otherPane = state.data ? h(React.Fragment, null, h('h3', null, '通知与工具（即改即存）'),
        h('div', { className: 'ssb-field ssb-field-wide' }, h('span', null, '异动提醒灵敏度'),
          h(Slider, { value: saved.preferences.jumpSensitivity ?? JUMP_SENSITIVITY.default, min: JUMP_SENSITIVITY.min, max: JUMP_SENSITIVITY.max, step: JUMP_SENSITIVITY.step, label: '异动提醒灵敏度', disabled: state.busy.write || state.busy.configuration, onChange: value => quiet(() => runtime.preferences({ jumpSensitivity: value }))() }),
          ...sensitivityLines(saved.preferences.jumpSensitivity ?? JUMP_SENSITIVITY.default).map((line, index) => h('span', { key: index, className: 'ssb-muted ssb-slider__hint' }, line))),
        h('div', { className: 'ssb-toolbar' }, h('div', { className: 'ssb-field' },
          h(Toggle, { label: '启用 AI 工具（让模型代查行情、代管自选）', checked: saved.preferences.toolEnabled === true, disabled: state.busy.write || state.busy.configuration, onChange: value => quiet(() => runtime.preferences({ toolEnabled: value }))() }),
          h(Toggle, { label: '记录请求日志（排障用，判定是否被限速）', checked: saved.preferences.requestLog === true, disabled: state.busy.write || state.busy.configuration, onChange: value => quiet(() => runtime.preferences({ requestLog: value }))() }),
          h('span', { className: 'ssb-muted' }, '关闭时模型看不到任何股票工具；打开后会向模型暴露一个股票工具（含行情、K线、快讯与自选读写）。')))) : null
      const pane = tab === 'sources' ? h(React.Fragment, null,
        !draft.providers.length ? h('div', { className: 'ssb-banner' }, '尚未配置任何数据源。点上方「应用推荐配置」一次装好内置的免凭据源（延迟未知、无SLA）。') : null,
        h('div', { className: 'ssb-section-head' }, h('h3', null, '数据源'), h(Button, { disabled: state.busy.configuration || draft.providers.length >= 8, onClick: () => { let n = 1; while (draft.providers.some(p => p.id === `ts-${n}`)) n++; change({ providers: [...draft.providers, defaultProvider(`ts-${n}`)] }) } }, '添加实例')),
        providerCards,
        h('div', { className: 'ssb-toolbar' }, h(Button, { primary: true, disabled: state.busy.configuration || !draft.providers.length, onClick: quiet(() => runtime.configuration(providersOnly, { keepRoutes: true })) }, '保存数据源'), h('span', { className: 'ssb-muted' }, '保存实例并剪除失效路由引用；能力分配在「市场与能力」页检查并保存'))) :
        tab === 'routes' ? h(React.Fragment, null,
        h('div', { className: 'ssb-section-head' }, h('h3', null, '市场与能力'), h('span', { className: 'ssb-muted', 'aria-live': 'polite' }, state.checkProgress || `${configuredMarkets} 个市场已配置，点行尾「改」调整，其余保持默认即可`)),
        h('div', { className: 'ssb-market-list' },
          h('div', { className: 'ssb-market-head', 'aria-hidden': 'true' },
            h('span', null, '市场'), h('span', null, '代码'), h('span', null, '行情来源'), h('span', null, '备用源'), h('span', null, '')),
          ...routeRows),
        h('div', { className: 'ssb-section-foot' },
          h('p', { className: 'ssb-muted' }, '目录、搜索、报价、日历、K线与分时可独立指定来源；未配置的能力不会隐式借用其他来源。展开任一市场可对单项能力做一次探测，结果只作参考，不阻塞保存。')),
        h('div', { className: 'ssb-toolbar' },
          h(Button, { primary: true, disabled: state.busy.configuration || !draft.routes.length, onClick: quiet(() => runtime.configuration(routesOnly)) }, '保存路由'),
          h(Button, { disabled: state.busy.configuration || state.busy.check || state.busy.checkRecommended || !draft.routes.length, onClick: quiet(async () => {
            const capsUsed = [...new Set(draft.routes.map(r => r.capability))]
            const result = await runtime.check({ providers: draft.providers, routes: draft.routes, capabilities: capsUsed })
            const current = runtime.getSnapshot().view.settingsDraft
            if (current && JSON.stringify({ providers: current.providers, routes: current.routes }) !== JSON.stringify({ providers: draft.providers, routes: draft.routes })) return
            const probes = { ...(current?.probes || draft.probes || {}) }
            for (const c of result.checks) probes[`${c.providerInstanceId}:${c.capability}:${c.market}`] = { status: c.status, ms: c.ms, error: c.error }
            change({ checkResults: result.checks, probes }, false)
          }) }, state.busy.check ? '正在全部测试…' : '全部测一次'),
          conflict ? null : h(Button, { disabled: state.busy.check || state.busy.configuration, onClick: discard }, '放弃草稿')),
        h('h3', null, '目录缓存'), h('div', { className: 'ssb-toolbar' }, ...Object.keys(BROWSE_MARKETS).filter(market => state.data.control.routes.some(r => ['catalog', 'calendar'].includes(r.capability) && r.market === market)).map(market => h(Button, { key: market, disabled: state.busy.sync || state.data.catalogs.some(c => c.market === market && c.syncing), onClick: quiet(async () => { const results = await runtime.sync(market); const errors = (results ?? []).filter(r => !r.ok); if (errors.length) tools.toast?.show(errors.map(r => r.error.message).join('；'), { kind: 'error' }) }) }, `同步${BROWSE_MARKETS[market]}`))),
        h('div', { 'aria-live': 'polite' }, ...state.data.catalogs.map(c => {
           const progress = c.progress ? `（${c.progress.loaded} / ${c.progress.total}）` : ''
           // 同步中也要带上上次失败: 只说"同步中"会让来源不可达看起来像在正常等待
           const status = c.syncing ? `同步中${progress}${c.syncError ? `（上次失败：${c.syncError.message}）` : ''}` : c.syncError ? `同步失败：${c.syncError.message}` : c.complete && c.fetchedAt != null ? timeText(c.fetchedAt) : '未同步'
           const retry = c.retryAfterMs > 0 ? ` · ${Math.ceil(c.retryAfterMs / 1000)} 秒后可重试` : ''
           return h('p', { key: `${c.market}:${c.capability}`, className: 'ssb-muted' }, `${BROWSE_MARKETS[c.market]} · ${CAP_LABEL[c.capability]} · ${status}${retry}${c.complete && (c.stale || c.syncing || c.syncError) ? ' · 保留旧缓存' : ''}`)
         })),
        ...Object.entries(state.data.routeSelections).filter(([id, selected]) => selected.providerInstanceId !== saved.routes.find(r => r.id === id)?.primaryInstanceId).map(([id, selected]) => h('div', { className: 'ssb-banner', key: id }, `${id}当前使用备用源 ${selected.providerInstanceId}。`, h(Button, { disabled: state.busy.switch, onClick: quiet(() => runtime.switchPrimary(id)) }, '检查并切回主源')))) :
        tab === 'other' ? otherPane :
        h(React.Fragment, null, h('h3', null, '显示偏好（即改即存）'), h('div', { className: 'ssb-toolbar' },
          h('div', { className: 'ssb-field' }, h('span', null, '刷新间隔'), h(Select, { value: saved.preferences.refreshSeconds, label: '刷新间隔', disabled: state.busy.write || state.busy.configuration, options: [15, 30, 60].map(n => ({ value: n, label: `${n}秒` })), onChange: value => quiet(() => runtime.preferences({ refreshSeconds: value }))() })),
          h('div', { className: 'ssb-field' }, h('span', null, '悬浮盯盘刷新'), h(Select, { value: saved.preferences.floatRefreshSeconds ?? FLOAT_FALLBACK_SECONDS, label: '悬浮盯盘刷新', disabled: state.busy.write || state.busy.configuration, options: FLOAT_INTERVALS.map(n => ({ value: n, label: `${n}秒` })), onChange: value => quiet(() => runtime.preferences({ floatRefreshSeconds: value }))() })),
          // 字号档位带上百分比, 用户不用猜"1.15 倍"是多大
          h('div', { className: 'ssb-field' }, h('span', null, '悬浮盯盘字号'), h(Select, { value: saved.preferences.floatFontScale ?? 1, label: '悬浮盯盘字号', disabled: state.busy.write || state.busy.configuration, options: FLOAT_FONT_SCALES.map(n => ({ value: n, label: `${Math.round(n * 100)}%` })), onChange: value => quiet(() => runtime.preferences({ floatFontScale: value }))() })),
          h('div', { className: 'ssb-field' }, h('span', null, '涨跌颜色'), h(Select, { value: saved.preferences.colorMode, label: '涨跌颜色', disabled: state.busy.write || state.busy.configuration, options: [{ value: 'red-up', label: '红涨绿跌' }, { value: 'green-up', label: '绿涨红跌' }], onChange: value => quiet(() => runtime.preferences({ colorMode: value }))() }))))
      const controlRoutes = saved.routes || []
      const enabled = (saved.providers || []).filter(p => p.enabled).length
      const markets = new Set(controlRoutes.map(r => r.market)).size
      const busyConfig = state.busy.configuration || state.busy.check || state.busy.checkRecommended
      // 检查结果只读展示: 失败项要能指到具体市场与来源, 不能只给一个数字
      const checkResult = state.view.recommendedCheck
      const checkFailures = checkResult ? checkResult.groups.flatMap(group => group.failures.map(failure => ({ ...failure, capability: group.capability }))) : []
      const checkReport = checkResult ? h('div', { className: 'ssb-check-report', role: 'status', 'aria-live': 'polite' },
        h('div', { className: 'ssb-check-head' },
          h('strong', null, `推荐配置检查：${checkResult.ready}/${checkResult.total} 项就绪`),
          h('span', { className: 'ssb-muted' }, `${timeText(checkResult.at)} · 内置推荐矩阵 · 只读，未修改配置`)),
        h('div', { className: 'ssb-check-groups' }, ...checkResult.groups.map(group => h('span', { key: group.capability, className: `ssb-check-group${group.ready < group.total ? ' ssb-check-bad' : ''}` }, `${CAPABILITY_LABELS[group.capability]} ${group.ready}/${group.total}`))),
        checkFailures.length
          ? h('ul', { className: 'ssb-check-failures' }, ...checkFailures.map((failure, index) => h('li', { key: `${failure.capability}:${failure.market}:${failure.providerInstanceId}:${index}` }, `${CAPABILITY_LABELS[failure.capability]} · ${BROWSE_MARKETS[failure.market] ?? failure.market} · ${failure.providerInstanceId}：${failure.status === 'skipped' ? (failure.error?.message || '本次未测') : (failure.error?.message || failure.error?.code || '不可用')}`)))
          : h('p', { className: 'ssb-muted' }, '全部目标通过。'))
        : null
      return h('section', { className: 'ssb-settings' },
        h('div', { className: 'ssb-settings-head' },
          h('div', { className: 'ssb-settings-intro' }, h('h2', null, '设置'), h('p', { className: 'ssb-muted' }, `${enabled} 个数据源 · ${controlRoutes.length} 条能力路由 · ${markets} 个市场；凭据由宿主凭据服务保管（接口不全时回退环境变量），这里只保存引用名与数据路由`)),
          h('div', { className: 'ssb-toolbar' },
            h(Button, { primary: true, disabled: busyConfig, title: '直接写入内置免凭据数据源与全部市场能力路由，不做探针、不剪枝；自选与显示偏好不受影响', onClick: quiet(() => runtime.applyRecommended()) }, state.busy.configuration ? '正在应用…' : '应用推荐配置'),
            h(Button, { disabled: busyConfig, title: '对内置推荐配置逐能力拉一次真实数据（含分时），报告哪些市场与来源不可用；不写配置', onClick: quiet(() => runtime.checkRecommended()) }, state.busy.checkRecommended ? (state.checkProgress || '正在检查…') : '检查推荐配置'))),
        checkReport,
        h('div', { className: 'ssb-tablist', role: 'tablist', 'aria-label': '设置分区' }, ...TABS.map(([key, label]) => h('button', { key, role: 'tab', 'aria-selected': tab === key, className: `ssb-tab${tab === key ? ' ssb-tab-on' : ''}`, onClick: () => change({ tab: key }, false) }, label))),
        conflict ? h('div', { className: 'ssb-banner ssb-error', role: 'alert' }, DRAFT_CONFLICT_MESSAGE, h(Button, { disabled: busyConfig, onClick: discard }, '放弃草稿')) : null,
        pane)
    }
    const CSS = `
.ssb-root,.ssb-float-root { --ssb-accent:var(--dsw-alias-brand-primary); --ssb-accent-deep:var(--dsw-alias-button-primary-hover); --ssb-on-accent:var(--dsw-alias-label-primary-inverted); --ssb-accent-wash:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent); --ssb-ok:var(--dsw-alias-state-success-primary); --ssb-warn:var(--dsw-alias-state-warn-primary); --ssb-danger:var(--dsw-alias-state-error-primary); --ssb-danger-deep:color-mix(in srgb,var(--dsw-alias-state-error-primary) 88%,var(--dsw-alias-label-primary)); --ssb-bg:var(--dsw-alias-bg-layer-1); --ssb-bg-sub:var(--dsw-alias-bg-layer-2); --ssb-bg-muted:var(--dsw-alias-bg-module-platform); --ssb-border:var(--dsw-alias-border-l2); --ssb-text:var(--dsw-alias-label-primary); --ssb-text-sub:var(--dsw-alias-label-secondary); --ssb-text-dim:var(--dsw-alias-label-tertiary); --ssb-hover:var(--dsw-alias-interactive-bg-hover); --ssb-radius-sm:var(--dsw-radius-sm); --ssb-radius-md:var(--dsw-radius-md); --ssb-radius-lg:var(--dsw-radius-lg); }
/* 图表区分色: 亮色取中低明度保证白底上不糊, 取值由 test/chart-colors.test.mjs 卡对比度与线间色差 */
.ssb-root,.ssb-float-root { --ssb-chart-ma-fast: hsl(45 96% 40%); --ssb-chart-ma-mid: hsl(280 88% 52%); --ssb-chart-ma-slow: hsl(189 94% 38%); --ssb-chart-ma-long: hsl(239 84% 56%); --ssb-chart-ema: hsl(330 81% 50%); --ssb-chart-boll-mid: hsl(217 91% 50%); --ssb-chart-boll-rail: hsl(213 90% 62%); --ssb-chart-bbi: hsl(160 84% 34%); --ssb-chart-mavol-fast: hsl(120 90% 38%); --ssb-chart-mavol-slow: hsl(74 80% 26%); --ssb-chart-cost: hsl(20 92% 45%); --ssb-chart-target: hsl(305 80% 45%); --ssb-chart-guide: hsl(215 16% 40%); --ssb-chart-separator: hsl(220 16% 20%); }
/* 暗色整体提亮一档, 否则深色线条直接溶进背景; 明暗标记由宿主写在 body 上 */
[data-ds-dark-theme] .ssb-root,[data-ds-dark-theme] .ssb-float-root { --ssb-chart-ma-fast: hsl(45 96% 58%); --ssb-chart-ma-mid: hsl(280 90% 72%); --ssb-chart-ma-slow: hsl(189 90% 58%); --ssb-chart-ma-long: hsl(239 88% 76%); --ssb-chart-ema: hsl(330 85% 68%); --ssb-chart-boll-mid: hsl(217 92% 68%); --ssb-chart-boll-rail: hsl(213 94% 80%); --ssb-chart-bbi: hsl(160 80% 56%); --ssb-chart-mavol-fast: hsl(120 90% 60%); --ssb-chart-mavol-slow: hsl(74 80% 48%); --ssb-chart-cost: hsl(20 95% 58%); --ssb-chart-target: hsl(305 85% 70%); --ssb-chart-guide: hsl(215 20% 72%); --ssb-chart-separator: hsl(220 18% 88%); }
/* 悬浮盯盘挂在 body 上, 与面板同源取色但不需要面板的整屏布局 */
.ssb-root { height:100%; min-width:0; overflow:auto; color:var(--ssb-text); background:var(--ssb-bg); font:inherit; font-size:13px; line-height:20px; }
.ssb-float-root { color:var(--ssb-text); font:inherit; font-size:calc(14px * var(--ssb-float-fs, 1)); line-height:20px; }
.ssb-root *,.ssb-float-root * { box-sizing:border-box; }
.ssb-page { height:100%; max-width:1280px; margin:0 auto; display:flex; flex-direction:column; padding:24px; }
.ssb-page > :not(.ssb-content) { flex-shrink:0; }
.ssb-root h1 { margin:0; font-size:20px; font-weight:500; line-height:28px; }.ssb-root h2 { margin:0; font-size:16px; font-weight:600; line-height:24px; }.ssb-root h3 { margin:24px 0 12px; font-size:14px; }
.ssb-tablist { display:flex; gap:24px; border-bottom:.5px solid var(--ssb-border); margin:0 0 16px; }
/* 自选分组 tab: 横向可滚动, 与设置页 tab 同一形态, 只在容器边距上去掉页面级间距 */
.ssb-tabs { display:flex; gap:4px; border-bottom:.5px solid var(--ssb-border); padding:0 16px; overflow-x:auto; }.ssb-tabs .ssb-tab { flex:0 0 auto; padding:10px 8px; }
/* 分组标签编辑: 已选 tags 用 chips, 可加入的已有标签用虚线 pill, 都是可点按钮而不是纯装饰 */
.ssb-tag-editor { display:grid; gap:8px; }.ssb-tag-chips,.ssb-tag-pills { display:flex; flex-wrap:wrap; gap:6px; }
.ssb-tag-chip { display:inline-flex; align-items:center; height:24px; padding:0 4px 0 8px; border-radius:999px; background:var(--ssb-accent-wash); color:var(--ssb-accent); font-size:11px; }
.ssb-tag-x { display:inline-flex; align-items:center; justify-content:center; min-width:24px; height:24px; border:0; background:transparent; color:inherit; font:inherit; line-height:1; padding:0; cursor:pointer; }.ssb-tag-x:hover { color:var(--ssb-danger); }
.ssb-tag-pill { border:1px dashed var(--ssb-border); background:transparent; color:var(--ssb-text-sub); border-radius:999px; height:24px; padding:0 10px; font:inherit; font-size:11px; cursor:pointer; }.ssb-tag-pill:hover { border-color:var(--ssb-accent); color:var(--ssb-accent); }
.ssb-tag-rename { padding:0 16px 8px; }.ssb-section-head .ssb-toolbar { margin:0; }.ssb-tab { font:inherit; font-size:13px; color:var(--ssb-text-sub); background:transparent; border:0; border-bottom:2px solid transparent; padding:10px 2px; cursor:pointer; }.ssb-tab-on { color:var(--ssb-text); border-bottom-color:var(--ssb-accent); font-weight:600; }.ssb-toolbar,.ssb-section-head,.ssb-row-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }.ssb-section-head { justify-content:space-between; padding:16px; }.ssb-root h2[tabindex="-1"]:focus { outline:none; }.ssb-toolbar { margin:12px 0; }
/* 顶栏与列表条各占一行: 标题区与节头取消后, 视图切换+操作、分组+概览+排序各挤进一行 */
.ssb-sr-only { position:absolute; width:1px; height:1px; margin:-1px; padding:0; overflow:hidden; clip-path:inset(50%); white-space:nowrap; border:0; }
.ssb-topbar { display:flex; align-items:center; justify-content:space-between; gap:16px; margin:0 0 16px; border-bottom:.5px solid var(--ssb-border); }
.ssb-topbar .ssb-tablist { flex:1 1 auto; min-width:0; overflow-x:auto; border-bottom:0; margin:0; }
.ssb-topbar-actions { display:flex; align-items:center; gap:8px; flex:0 0 auto; flex-wrap:wrap; }
.ssb-listbar { display:flex; align-items:center; gap:8px; padding:0 16px; border-bottom:.5px solid var(--ssb-border); }
.ssb-listbar .ssb-tabs { flex:1 1 auto; min-width:0; border-bottom:0; padding:0; }
.ssb-listbar .ssb-toolbar { margin:0; }
.ssb-listbar-tools { display:flex; align-items:center; gap:8px; flex:0 0 auto; }
/* 概览只剩涨跌与更新时间: 11px 淡色小字挂在 tab 条右端, 不另占横幅 */
.ssb-listbar-meta { font-size:11px; line-height:16px; color:var(--ssb-text-dim); white-space:nowrap; }
.ssb-button { color:var(--ssb-text); background:transparent; border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-sm); min-height:32px; padding:0 12px; font:inherit; font-size:13px; cursor:pointer; transition:background .15s; white-space:nowrap; }.ssb-button:hover { background:var(--dsw-alias-interactive-bg-hover); }.ssb-button.ssb-primary { background:var(--ssb-accent); color:var(--ssb-on-accent); border-color:var(--ssb-accent); }.ssb-button.ssb-primary:hover { background:var(--ssb-accent-deep); }.ssb-button.ssb-danger { color:var(--ssb-danger); }
.ssb-button.ssb-danger-solid { background:var(--ssb-danger); border-color:var(--ssb-danger); color:var(--ssb-on-accent); }
.ssb-button.ssb-danger-solid:hover:not(:disabled) { background:var(--ssb-danger-deep); border-color:var(--ssb-danger); color:var(--ssb-on-accent); }
.ssb-confirm { display:grid; gap:16px; }
.ssb-confirm-text { margin:0; font-size:14px; line-height:22px; color:var(--ssb-text); }
.ssb-confirm-actions { display:flex; justify-content:flex-end; gap:8px; }
.ssb-root button:disabled { opacity:.5; cursor:not-allowed; }.ssb-root :focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:2px; }
.ssb-root input:not([type=checkbox]) { background:var(--ssb-bg); color:var(--ssb-text); border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-sm); min-height:32px; padding:6px 8px; font:inherit; max-width:100%; }
.ssb-select { position:relative; display:inline-flex; min-width:0; max-width:100%; }
.ssb-select-trigger { display:inline-flex; align-items:center; justify-content:space-between; gap:8px; min-height:32px; padding:6px 8px; background:var(--ssb-bg); color:var(--ssb-text); border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-sm); font:inherit; font-size:13px; line-height:1.4; text-align:left; cursor:pointer; max-width:100%; }
.ssb-select-trigger:hover:not(:disabled) { border-color:var(--ssb-text-dim); }
.ssb-select-trigger:disabled { opacity:.5; cursor:not-allowed; }
.ssb-select-value { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ssb-select-caret { flex:none; width:6px; height:6px; border-right:1.5px solid var(--ssb-text-sub); border-bottom:1.5px solid var(--ssb-text-sub); transform:translateY(-2px) rotate(45deg); }
.ssb-select-menu { position:fixed; z-index:70; display:flex; flex-direction:column; gap:1px; padding:4px; overflow:auto; background:var(--ssb-bg-sub); border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-sm); box-shadow:var(--dsw-shadow-lv3); }
.ssb-select-menu[hidden] { display:none; }
.ssb-select-option { display:flex; align-items:center; min-height:28px; padding:4px 8px; border-radius:var(--ssb-radius-sm); font-size:13px; color:var(--ssb-text); white-space:nowrap; cursor:pointer; }
.ssb-select-option-active { background:var(--ssb-hover); }
.ssb-select-option[aria-selected="true"] { color:var(--ssb-accent); }
.ssb-select-option[aria-selected="true"].ssb-select-option-active { background:var(--ssb-accent-wash); }.ssb-select-option-unavailable { color:var(--ssb-danger); cursor:default; }.ssb-select-value-invalid { color:var(--ssb-danger); }.ssb-field { display:flex; flex-direction:column; gap:6px; min-width:0; }
/* 滑块要横向铺开才调得准, 独占一行; 数值贴在右端, 与其它读数同一套等宽数字 */
.ssb-field-wide { flex:1 1 100%; max-width:520px; }
.ssb-slider { display:flex; align-items:center; gap:8px; min-width:0; }
.ssb-slider input { flex:1 1 auto; min-width:0; height:20px; margin:0; accent-color:var(--ssb-accent); cursor:pointer; }
.ssb-slider__hint { font-size: 11px; }
.ssb-slider__value { flex:0 0 auto; min-width:34px; text-align:right; font-variant-numeric:tabular-nums; font-family:var(--ds-font-family-code); color:var(--ssb-text-sub); }.ssb-muted { color:var(--ssb-text-sub); }.ssb-code,.ssb-source { display:block; font-size:11px; }.ssb-code,.ssb-number { font-family:var(--ds-font-family-code); font-variant-numeric:tabular-nums; }.ssb-code { color:var(--ssb-text-sub); margin-top:4px; }.ssb-small { font-size:13px; margin-left:12px; }
.ssb-species { display:inline-block; margin-right:4px; padding:0 4px; border-radius:var(--ssb-radius-sm); border:1px solid var(--ssb-border); color:var(--ssb-text-sub); font-size:10px; line-height:14px; vertical-align:1px; }
.ssb-content { display:flex; flex:1 0 0; min-height:min-content; }
/* 确认层是窄模态, 与 880px 的设置模态分开定宽 */
.ssb-modal-card.ssb-confirm-card { width:min(420px,94vw); }
/* 浮层须压过宿主侧栏拖拽手柄; 取 60 与其它插件弹窗同档, 仍在宿主抽屉遮罩之下 */
.ssb-overlay { position:fixed; inset:0; background:color-mix(in srgb, var(--dsw-alias-label-primary) 45%, transparent); display:flex; z-index:60; animation:ssb-fade .15s ease-out; }.ssb-drawer { animation:ssb-slide .2s ease-out; }.ssb-modal-card {}@keyframes ssb-fade { from { opacity:0; } }@keyframes ssb-slide { from { transform:translateX(40px); opacity:0; } }.ssb-overlay-drawer { justify-content:flex-end; }.ssb-confirm-scrim { position:absolute; inset:0; z-index:1; display:flex; align-items:center; justify-content:center; padding:24px; background:color-mix(in srgb, var(--ssb-text) 35%, transparent); }.ssb-overlay-modal { align-items:center; justify-content:center; padding:24px; }.ssb-drawer { position:relative; z-index:0; width:min(80vw,94vw); height:100%; overflow:auto; background:var(--ssb-bg); border-left:1px solid var(--ssb-border); box-shadow:var(--dsw-shadow-lv3); padding:16px; }.ssb-modal-card { width:min(880px,94vw); max-height:88vh; overflow:auto; background:var(--ssb-bg); border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-lg); box-shadow:var(--dsw-shadow-lv3); padding:16px; }.ssb-drawer-head { display:flex; justify-content:flex-end; }.ssb-drawer .ssb-detail, .ssb-drawer .ssb-settings { border:0; padding:0; background:transparent; }.ssb-list-pane,.ssb-detail { border:.5px solid var(--ssb-border); border-radius:var(--ssb-radius-md); min-width:0; }.ssb-detail { padding:16px; background:var(--ssb-bg-sub); }.ssb-detail .ssb-section-head { padding:0; }.ssb-detail-price { font-size:28px; margin:20px 0 4px; }.ssb-table-scroll { min-height:0; overflow:auto; border-radius:0 0 var(--ssb-radius-md) var(--ssb-radius-md); }.ssb-table { width:100%; border-collapse:collapse; table-layout:auto; }.ssb-table th { color:var(--ssb-text-sub); font-weight:400; font-size:12px; background:var(--ssb-bg-sub); position:sticky; top:0; z-index:1; }.ssb-table td,.ssb-table th { padding:8px 12px; text-align:left; border-top:.5px solid var(--ssb-border); }.ssb-table td.ssb-number { text-align:right; white-space:nowrap; }.ssb-table tr:hover { background:var(--dsw-alias-interactive-bg-hover); }.ssb-selected { background:var(--ssb-accent-wash); }.ssb-stock-name { font:inherit; color:inherit; background:transparent; border:0; padding:0; text-align:left; cursor:pointer; }.ssb-stale td.ssb-number { opacity:.65; }.ssb-up { color:var(--ssb-danger); }.ssb-down { color:var(--ssb-ok); }.ssb-green-up .ssb-up { color:var(--ssb-ok); }.ssb-green-up .ssb-down { color:var(--ssb-danger); }
/* 列表悬停浮层由宿主 Tooltip 挂在 portal 上, 拿不到插件根作用域的调色变量与色偏, 在这里补一份。
   少补一个, 该槽位在卡片里就退回宿主正文色, 编号与提示语会跟正文一样黑——层次就是这么丢的 */
.ssb-row-tip { color:var(--ssb-text); --ssb-text:var(--dsw-alias-label-primary); --ssb-text-sub:var(--dsw-alias-label-secondary); --ssb-text-dim:var(--dsw-alias-label-tertiary); --ssb-ok:var(--dsw-alias-state-success-primary); --ssb-warn:var(--dsw-alias-state-warn-primary); --ssb-danger:var(--dsw-alias-state-error-primary); }
/* 抬头: 名称 + 代号; 下面是现价与涨跌幅, 与缩小成球的卡片同一套读数 */
.ssb-row-tip-head { font-weight:600; margin-bottom:2px; }
/* 代号不是必读: 比抬头小两号并取淡色; 提示语再小两号, 只作补充 */
.ssb-row-tip-code { font-size:10px; font-weight:400; color:var(--ssb-text-dim); }
.ssb-row-tip-quote { display:flex; gap:10px; margin-bottom:2px; }
.ssb-row-tip-hint { margin-top:4px; font-size:6px; color:var(--ssb-text-dim); opacity:.75; }
/* 宿主 Tooltip 把箭头绝对定位在提示框底边之外, 而它的滚动容器就是提示框本身: 箭头落在底边时
   框内凭空多出 7px 可滚区, 卡片右侧挂出一条滚动条。这里只关掉装本插件卡片的提示框的滚动,
   不动共享组件, 也不影响其他插件的长提示 */
.dct-tip:has(> .ssb-row-tip) { overflow: visible; }
/* 离线兜底提示: 图下方一行小字, 说清这条线是当日缓存与补了几个点, 不抢图的视线 */
.ssb-float-offline { margin:4px 0 0; font-size:calc(12px * var(--ssb-float-fs, 1)); line-height:1.4; color:var(--ssb-text-dim); }
.ssb-table th.ssb-number { text-align:right; }.ssb-table th.ssb-col-status { text-align:right; }
.ssb-table td { vertical-align:middle; padding-top:8px; padding-bottom:8px; }.ssb-table td:first-child { max-width:240px; }
.ssb-stock-name { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:100%; }
/* 行情列表: 单行紧凑, 列宽定宽右对齐, 行高按 32px 量级标尺(见 design 规范) */
.ssb-list-pane { container-type:inline-size; display:flex; flex:1 1 auto; flex-direction:column; min-height:0; }
/* 矮窗口优先让整页溢出，保留表头和至少一行行情的滚动空间 */
.ssb-list-pane > .ssb-table-scroll { flex:1 0 calc(32px + 40px); contain:size; }
.ssb-list-pane > :not(.ssb-table-scroll) { flex-shrink:0; }
.ssb-rows { display:flex; flex-direction:column; }
/* 表头与数据行共用同一套列模板, 保证逐列对齐; 数值列右对齐且等宽数字, 长内容不再挤占相邻列。
   数值列宽按该列最长读数定: 现价与涨跌额留出六位整数(47070.96 / +43.00000000 不再顶到列沿);
   列距 12px 是相邻两列读数之间的最小气口, 任何一列收窄都会把胶囊推向邻列 */
.ssb-row-head,.ssb-row-main { display:grid; grid-template-columns:12px minmax(140px,1fr) 104px 80px 104px 88px 152px 96px 64px 72px 16px; column-gap:12px; align-items:center; font-variant-numeric:tabular-nums; }
/* 胶囊自带左右内边距: 内容盒得过宽时只有胶囊右沿能贴住列沿, 文字仍与表头错开 */
.ssb-row-main > .ssb-cell-pct,.ssb-row-head > .ssb-cell-pct { box-sizing:border-box; padding:0 6px; }
.ssb-row-head { height:32px; padding:0 12px; font-size:12px; color:var(--ssb-text-sub); border-bottom:1px solid var(--ssb-border); }
.ssb-row-head .ssb-cell-price,.ssb-row-head .ssb-cell-pct,.ssb-row-head .ssb-cell-change,.ssb-row-head .ssb-cell-range,.ssb-row-head .ssb-cell-amount,.ssb-row-head .ssb-cell-amplitude,.ssb-row-head .ssb-cell-pl { font-family:inherit; color:inherit; }
.ssb-row-main > .ssb-cell-price,.ssb-row-main > .ssb-cell-pct,.ssb-row-main > .ssb-cell-change,.ssb-row-main > .ssb-cell-open,.ssb-row-main > .ssb-cell-range,.ssb-row-main > .ssb-cell-amount,.ssb-row-main > .ssb-cell-amplitude,.ssb-row-main > .ssb-cell-pl,.ssb-row-head > span:nth-child(n+3) { justify-self:end; }
.ssb-row-main > .ssb-cell-price,.ssb-row-main > .ssb-cell-range,.ssb-row-main > .ssb-cell-amount { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ssb-row { padding:0 12px; cursor:pointer; }
.ssb-row-main { height:40px; font-size:12px; }
.ssb-row:hover { background:var(--dsw-alias-interactive-bg-hover); }
.ssb-row.ssb-selected { background:var(--ssb-accent-wash); }
.ssb-row.ssb-stale { opacity:.72; }
.ssb-row.ssb-pinned { box-shadow:inset 2px 0 0 var(--ssb-accent); }
.ssb-row.ssb-dragging { opacity:.4; }
.ssb-row.ssb-drop-before { box-shadow:inset 0 2px 0 var(--ssb-accent); }
.ssb-row.ssb-drop-after { box-shadow:inset 0 -2px 0 var(--ssb-accent); }
.ssb-grip { flex:0 0 12px; color:var(--ssb-text-dim); cursor:grab; opacity:0; user-select:none; line-height:1; font-size:12px; }
.ssb-row:hover .ssb-grip { opacity:1; }
.ssb-row.ssb-dragging .ssb-grip { cursor:grabbing; }
.ssb-row .ssb-stock-name { min-width:0; font-size:13px; font-weight:500; display:flex; align-items:baseline; gap:6px; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.ssb-row-head .ssb-col-name { min-width:0; }
.ssb-row .ssb-code { margin-top:0; flex:0 0 auto; font-size:11px; color:var(--ssb-text-dim); }
.ssb-cell-price,.ssb-cell-pct,.ssb-cell-change,.ssb-cell-open,.ssb-cell-amount,.ssb-cell-amplitude,.ssb-cell-pl { text-align:right; white-space:nowrap; font-variant-numeric:tabular-nums; font-family:var(--ds-font-family-code); }
.ssb-cell-range { white-space:nowrap; color:var(--ssb-text-dim); font-variant-numeric:tabular-nums; font-family:var(--ds-font-family-code); }
.ssb-cell-price { font-size:14px; font-weight:600; }
.ssb-cell-amount,.ssb-cell-amplitude,.ssb-cell-open { color:var(--ssb-text-dim); }
.ssb-col-status { justify-self:end; }
.ssb-pill { display:inline-block; padding:0 6px; border-radius:var(--ssb-radius-sm); background:color-mix(in srgb, currentColor 12%, transparent); }



/* 宽度不足以保留完整列间距时，次要指标排到下一行。
   只要还留着涨跌额列, 涨跌幅与涨跌额就必须同宽: 两列不等宽会让胶囊装不下自身内容, 溢到相邻列上;
   数值列加宽后, 表头被略掉的行区仍要按读数留位(六位整数现价、八位小数涨跌额), 不把两串数字挤成一团 */
.ssb-row-sub, .ssb-row-sub > .ssb-kv-change { display:none; }
@container (max-width:1100px) {
  .ssb-row-head { display:none; }
  .ssb-row { padding:6px 10px; }
  .ssb-row-main { grid-template-columns:12px minmax(0,1fr) 100px 80px 104px 64px 16px; column-gap:8px; height:auto; }
  .ssb-cell-open,.ssb-cell-range,.ssb-cell-amount,.ssb-cell-amplitude,.ssb-cell-pl { display:none; }
  .ssb-row-sub { display:flex; flex-wrap:wrap; gap:2px 10px; margin-top:2px; padding-left:20px; font-size:12px; color:var(--ssb-text-dim); font-variant-numeric:tabular-nums; font-family:var(--ds-font-family-code); }
}
@container (max-width:700px) {
  /* 窄容器先让出概览小字: 分组 tab 与排序比"几分钟前更新"更需要位置 */
  .ssb-listbar-meta { display:none; }
}
@container (max-width:380px) {
  .ssb-row-main { grid-template-columns:12px minmax(0,1fr) 100px 16px; column-gap:4px; }
  .ssb-row-main > .ssb-cell-change { display:none; }
  .ssb-row-sub > .ssb-kv-change { display:inline-flex; }
}
.ssb-kv { display:inline-flex; gap:4px; white-space:nowrap; }
/* 悬浮盯盘: 固定右下角, 尺寸以 4px 刻度, 只做轻边框分层不挂阴影。
   字号收一号后 288 宽即可容纳名称与两列读数, 代号已退出列表行, 不再占宽度 */
.ssb-float { position:fixed; right:24px; bottom:24px; z-index:60; width:calc(288px * var(--ssb-float-fs, 1)); max-height:calc(100vh - 48px); display:flex; flex-direction:column; gap:8px; padding:12px; background:var(--ssb-bg); border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-lg); box-shadow:var(--dsw-shadow-lv3); font-size:calc(12px * var(--ssb-float-fs, 1)); }
/* 缩成球: 只留当前标的的现价与涨跌幅, 点一下回到完整悬浮窗; 球本身就是拖动把手 */
.ssb-float-mini { width:auto; padding:0; gap:0; background:transparent; border:0; box-shadow:none; }
.ssb-float-ball { display:inline-flex; align-items:center; justify-content:center; gap:6px; height:34px; padding:0 8px 0 12px; font:inherit; background:var(--ssb-bg); border:1px solid var(--ssb-border); border-radius:999px; box-shadow:var(--dsw-shadow-lv3); cursor:grab; touch-action:none; }
/* 无涨跌才用正文色: 这条写在基础规则里会把 .ssb-up/.ssb-down 压掉, 球就永远是一色 */
.ssb-float-ball:not(.ssb-up):not(.ssb-down) { color:var(--ssb-text); }
.ssb-float-ball:active { cursor:grabbing; }
.ssb-float-ball:hover { border-color:var(--ssb-accent); }
.ssb-float-ball:focus-visible { outline:2px solid var(--ssb-accent); outline-offset:2px; }
.ssb-float-ball-quote { display:flex; align-items:center; gap:8px; }
/* 涨跌由涨跌幅那一段报色并独占一颗浅底胶囊, 现价留正文色: 两段同色会把"值"和"幅度"糊成一片 */
.ssb-float-ball-price { color:var(--ssb-text); font-family:var(--ds-font-family-code); font-variant-numeric:tabular-nums; font-size:calc(14px * var(--ssb-float-fs, 1)); line-height:1; }
.ssb-float-ball-pct { font-family:var(--ds-font-family-code); font-variant-numeric:tabular-nums; font-size:calc(11.5px * var(--ssb-float-fs, 1)); line-height:1; padding:3px 7px; border-radius:999px; background:color-mix(in srgb, currentColor 12%, transparent); }
/* 陈旧或更新失败时在价格前点一个告警色圆点: 球面不写字, 但不能让旧价看着像实时 */
.ssb-float-ball-stale::before,.ssb-float-ball-error::before { content:''; width:6px; height:6px; border-radius:50%; flex:0 0 auto; }
.ssb-float-ball-stale::before { background:var(--ssb-warn); }
.ssb-float-ball-error::before { background:var(--ssb-danger); }
/* 拖动只从标题条发起: touch-action 取的是路径交集, 父级给 none 会把列表的 pan-y 一起废掉 */
.ssb-float { touch-action:pan-y; }
.ssb-float-head { position:relative; display:flex; align-items:center; gap:8px; touch-action:none; cursor:grab; }
.ssb-float-list,.ssb-picker-scroll { touch-action:pan-y; }
/* 身份区独占剩余宽度, 工具区固定不伸缩: 名称是唯一可伸缩项, 只有它该让位 */
.ssb-float-id { display:flex; align-items:baseline; gap:6px; flex:1 1 auto; min-width:0; }
.ssb-float-tools { display:flex; align-items:center; gap:4px; flex:0 0 auto; }
.ssb-float-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:calc(13px * var(--ssb-float-fs, 1)); font-weight:500; }
.ssb-float-icon { width:20px; height:20px; display:inline-flex; align-items:center; justify-content:center; font:inherit; font-size:calc(13px * var(--ssb-float-fs, 1)); line-height:1; color:var(--ssb-text-sub); background:transparent; border:0; border-radius:var(--ssb-radius-sm); cursor:pointer; }
.ssb-float-icon:hover { color:var(--ssb-text); background:var(--ssb-accent-wash); }
/* 菜单展开时入口保持高亮: 浮层与触发点要有视觉连接 */
.ssb-float-menu-open { color:var(--ssb-text); background:var(--ssb-accent-wash); }
/* 二级菜单: 右对齐挂在 ⋯ 下, 浮在内容之上, 不参与标题条宽度分配 */
.ssb-float-menu { position:absolute; right:0; top:calc(100% + 4px); z-index:3; min-width:172px; display:flex; flex-direction:column; gap:2px; padding:4px; background:var(--ssb-bg-sub); border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-md); box-shadow:var(--dsw-shadow-lv3); cursor:default; }
.ssb-float-menu-item { display:flex; align-items:center; gap:8px; padding:6px 8px; font:inherit; font-size:calc(12px * var(--ssb-float-fs, 1)); color:var(--ssb-text); text-align:left; background:transparent; border:0; border-radius:var(--ssb-radius-sm); cursor:pointer; }
.ssb-float-menu-item:hover { background:var(--ssb-hover); }
.ssb-float-menu-item svg { flex:0 0 auto; color:var(--ssb-text-sub); }
.ssb-float-menu-item.ssb-float-menu-danger { color:var(--ssb-danger); }
.ssb-float-menu-item.ssb-float-menu-danger svg { color:var(--ssb-danger); }
.ssb-float-menu-meta { margin-left:auto; font-size:calc(11.5px * var(--ssb-float-fs, 1)); color:var(--ssb-text-dim); font-variant-numeric:tabular-nums; }
.ssb-float-menu-sep { height:1px; margin:4px; background:var(--ssb-border); }
.ssb-float-quote { display:flex; align-items:baseline; gap:8px; }
.ssb-float-price { font-size:calc(19px * var(--ssb-float-fs, 1)); line-height:1.3; font-family:var(--ds-font-family-code); font-variant-numeric:tabular-nums; }
.ssb-float-pct { font-size:calc(12px * var(--ssb-float-fs, 1)); }
/* 持仓盈亏: 设了成本才出现, 靠右收在行情读数之后; 方向色沿用 .ssb-up/.ssb-down, 无方向才用次要文字色 */
.ssb-float-pl { margin-left:auto; font-size:calc(11.5px * var(--ssb-float-fs, 1)); }
.ssb-float-spark { width:100%; height:88px; display:block; }
/* 分时悬停: 光标线、标记线与读出浮层 */
.ssb-float-spark-wrap { position:relative; cursor:crosshair; user-select:none; touch-action:pan-y; }
.ssb-float-spark-wrap:active { cursor:grabbing; }
.ssb-float-markline { stroke:var(--ssb-text-dim); stroke-width:1; stroke-dasharray:2 3; vector-effect:non-scaling-stroke; opacity:.75; }
.ssb-float-markline-cost { stroke:var(--ssb-chart-cost); }
.ssb-float-markline-target { stroke:var(--ssb-chart-target); }
.ssb-float-cursor { stroke:var(--ssb-text-sub); stroke-width:1; vector-effect:non-scaling-stroke; opacity:.55; }
.ssb-float-dot { fill:var(--ssb-text); }
.ssb-float-hover { position:absolute; top:2px; right:44px; z-index:2; pointer-events:none; display:flex; align-items:baseline; gap:4px; padding:2px 4px; border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-sm); background:var(--ssb-bg); box-shadow:var(--dsw-shadow-lv3); font-size:calc(11.5px * var(--ssb-float-fs, 1)); color:var(--ssb-text-sub); font-variant-numeric:tabular-nums; }
.ssb-float-hover strong { font-size:calc(12px * var(--ssb-float-fs, 1)); font-weight:600; }
/* 右侧价格刻度: 每个价位配一个实心小点, 只给数字看不出对应位置 */
.ssb-float-axis { position:absolute; top:0; right:0; bottom:0; width:40px; pointer-events:none; font-size:calc(11.5px * var(--ssb-float-fs, 1)); color:var(--ssb-text-dim); font-variant-numeric:tabular-nums; font-family:var(--ds-font-family-code); }
.ssb-float-tick { position:absolute; right:36px; width:6px; height:2px; border-radius:999px; background:var(--ssb-text-sub); transform:translateY(-50%); }
.ssb-float-tick-value { position:absolute; right:1px; transform:translateY(-50%); white-space:nowrap; }
/* 标记价常驻行: 图外再给一份完整清单, 范围外的标记也能看到 */
.ssb-float-marks { display:flex; flex-wrap:wrap; gap:2px 8px; font-size:calc(11.5px * var(--ssb-float-fs, 1)); font-variant-numeric:tabular-nums; font-family:var(--ds-font-family-code); }
/* 列表悬停浮层用 fixed 定位, 列表容器的 overflow:auto 裁不到它 */
/* 曲线用 currentColor 取色: 有涨跌时由 .ssb-up/.ssb-down 决定, 只在两者都没有时退回次要文字色 */
.ssb-float-chart:not(.ssb-up):not(.ssb-down) { color:var(--ssb-text-sub); }
.ssb-float-line { fill:none; stroke:currentColor; stroke-width:1.5; vector-effect:non-scaling-stroke; }
.ssb-float-area { fill:currentColor; opacity:.12; stroke:none; }
.ssb-float-base { stroke:var(--ssb-text-dim); stroke-width:1; stroke-dasharray:3 3; vector-effect:non-scaling-stroke; opacity:.6; }
.ssb-float-error { margin:0; height:88px; display:flex; align-items:center; color:var(--ssb-text-sub); }
.ssb-float-foot { display:flex; align-items:center; gap:8px; }
/* 翻页贴着序号: 「第几只」与「上一只/下一只」是同一件事, 底部给它们一组的位置 */
.ssb-float-nav { display:flex; align-items:center; gap:2px; flex:1 1 auto; min-width:0; }
.ssb-float-stamp { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:calc(11.5px * var(--ssb-float-fs, 1)); color:var(--ssb-text-sub); font-family:var(--ds-font-family-code); font-variant-numeric:tabular-nums; }
/* 陈旧只给一个圆点: 告警色作 10px 正文在亮色主题上对比度不足, 颜色不当唯一信号, 文案由 aria-label 与 title 承担 */
.ssb-float-stamp-stale::before { content:''; display:inline-block; width:6px; height:6px; margin-right:4px; border-radius:50%; background:var(--ssb-warn); vertical-align:middle; }
/* 铃铛是开关不是动作: 打开后填实并取主色, 空心时与其它图标同色; 与右侧两个按钮成组, 不夹在时刻后面 */
.ssb-float-bell { margin-left:auto; }
.ssb-float-bell.on { color:var(--ssb-accent); }
.ssb-float-jump.on { color:var(--ssb-accent); }
/* 标记价被穿越时的瞬时高亮: 无通知插件可用的降级线路, 5 秒后由状态移除 */
.ssb-float-alerting { border-color:var(--ssb-accent); animation:ssb-float-pulse 1s ease-in-out 3; }
@keyframes ssb-float-pulse { 50% { box-shadow:0 0 0 4px var(--ssb-accent-wash), var(--dsw-shadow-lv3); } }
@media (prefers-reduced-motion:reduce) { .ssb-float-alerting { animation:none; } }
/* 刷新开关是图标按钮, 与铃铛、详情共用同一尺寸与颜色; 状态只由形状表达, 不给运行态单独上色 */
.ssb-float-live { color:var(--ssb-text-sub); }
.ssb-float-live-error { color:var(--ssb-warn) !important; }
.ssb-float-live:disabled { opacity:.5; cursor:not-allowed; }
/* 列表模式: 每行一只标的, 单击只换选, 双击(或 Enter)进该只的分时 */
.ssb-float-list { flex:0 1 auto; min-height:0; display:flex; flex-direction:column; gap:2px; max-height:min(300px, 45vh); overflow:auto; }
/* 选择器只有行区滚动: 头部(计数/全选/完成)留在浮窗上, 勾完最后一只不用滚回顶部找出口 */
.ssb-float-picker { flex:0 1 auto; min-height:0; display:flex; flex-direction:column; gap:2px; max-height:min(300px, 45vh); }
.ssb-picker-scroll { flex:1 1 auto; min-height:0; display:flex; flex-direction:column; gap:2px; overflow:auto; }
.ssb-picker-head { flex:0 0 auto; display:flex; align-items:center; gap:6px; padding:4px 2px 2px; font-size:10px; color:var(--ssb-text-dim); border-top:1px solid var(--ssb-border); }
.ssb-float-picker .ssb-picker-head:first-child { border-top:none; }
.ssb-picker-head > span { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ssb-picker-hint { margin:0; padding:0 2px 4px; color:var(--ssb-text-sub); font-size:10px; line-height:16px; }
.ssb-picker-exit { justify-content:flex-end; }
.ssb-picker-all { flex:0 0 auto; padding:1px 6px; font:inherit; font-size:10px; color:var(--ssb-accent); background:transparent; border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-sm); cursor:pointer; }
.ssb-picker-all:hover { border-color:var(--ssb-accent); }
.ssb-float-row { display:flex; align-items:baseline; column-gap:8px; padding:4px 6px; font:inherit; text-align:left; color:inherit; background:transparent; border:0; border-radius:var(--ssb-radius-sm); cursor:pointer; }
.ssb-float-row:not(.ssb-float-row-on):hover { background:var(--dsw-alias-interactive-bg-hover); }
.ssb-float-row-on { background:var(--ssb-accent-wash); }
.ssb-float-row-name { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
/* 代码用小号淡字: 只说清"是哪只", 不跟名称抢注意力 */
/* 代号只在标题与悬停卡片上出现, 压到最小的可读字号, 不跟名称抢注意力 */
.ssb-float-code { flex:none; font-size:calc(9.5px * var(--ssb-float-fs, 1)); font-weight:400; color:var(--ssb-text-dim); font-variant-numeric:tabular-nums; }
.ssb-float-count { flex:none; align-self:center; min-width:16px; padding:0 6px; border-radius:999px; background:var(--ssb-bg-muted); color:var(--ssb-text-sub); font-size:calc(11.5px * var(--ssb-float-fs, 1)); line-height:16px; text-align:center; font-variant-numeric:tabular-nums; }
.ssb-float-row-price { font-size:calc(12px * var(--ssb-float-fs, 1)); }
.ssb-float-row-pct { width:calc(52px * var(--ssb-float-fs, 1)); text-align:right; font-size:calc(11.5px * var(--ssb-float-fs, 1)); }
/* 列表模式一行三列: 名称/现价/当日涨跌, 每只票固定一行, 不换行; 代号进悬停卡片 */
/* 返回: 图标 + 主色浅底, 一眼是「可点的动作」而不是灰色装饰。不用橙/红: 本包语义里橙=告警、红=危险,
   导航动作染成那两色会被读成破坏性操作。只在图形模式出现, 不占列表模式的标题条 */
.ssb-float-back { width:20px; height:20px; display:inline-flex; align-items:center; justify-content:center; padding:0; font:inherit; color:var(--ssb-accent); background:var(--ssb-accent-wash); border:0; border-radius:var(--ssb-radius-sm); cursor:pointer; }
.ssb-float-back:hover { color:var(--ssb-on-accent); background:var(--ssb-accent); }
.ssb-float-picker .ssb-switch { font-size:calc(11.5px * var(--ssb-float-fs, 1)); }
.ssb-dot { display:inline-block; width:6px; height:6px; border-radius:50%; background:var(--ssb-ok); flex:0 0 auto; }.ssb-dot.ssb-dot-warn { background:var(--ssb-warn); }.ssb-dot.ssb-dot-danger { background:var(--ssb-danger); }.ssb-dot.ssb-dot-idle { background:var(--ssb-text-dim); }
.ssb-facts { display:grid; grid-template-columns:1fr 1fr; gap:8px; border-top:1px solid var(--ssb-border); padding-top:16px; margin-top:16px; }.ssb-mark-list { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; }.ssb-mark-row { display:grid; grid-template-columns:44px minmax(0,1fr) 72px auto; align-items:center; gap:8px; min-height:32px; border-bottom:1px solid var(--ssb-border); }.ssb-mark-row:last-child { border-bottom:0; }.ssb-mark-row .ssb-number { justify-self:end; }.ssb-mark-row .ssb-button { min-height:24px; padding:2px 8px; border-color:transparent; }.ssb-mark-row .ssb-button:hover { background:color-mix(in srgb, var(--ssb-danger) 10%, transparent); }.ssb-mark-kind { color:var(--ssb-text-sub); font-size:11px; }.ssb-mark-pct { justify-self:end; font-variant-numeric:tabular-nums; }.ssb-credential { display:grid; gap:8px; justify-items:start; }.ssb-credential .ssb-field { width:100%; }.ssb-credential-actions { display:flex; align-items:center; gap:8px; }.ssb-facts dt { color:var(--ssb-text-sub); }.ssb-facts dd { margin:0; text-align:right; overflow-wrap:anywhere; font-family:var(--ds-font-family-code); }.ssb-detail-forms { display:grid; gap:12px; border-top:1px solid var(--ssb-border); padding-top:16px; margin-top:16px; }.ssb-forms-head { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }.ssb-forms-head h3 { margin:0; font-size:12px; font-weight:600; color:var(--ssb-text-sub); }.ssb-forms-actions { margin:0; }.ssb-forms-body { display:grid; grid-template-columns:repeat(auto-fit,minmax(280px,1fr)); gap:16px 32px; align-items:start; }.ssb-form-block { display:grid; gap:8px; align-content:start; min-width:0; max-width:480px; }.ssb-form-block h4 { margin:0; font-size:11px; font-weight:400; color:var(--ssb-text-dim); }.ssb-inline-form { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }.ssb-inline-field { display:flex; align-items:center; gap:8px; min-width:0; }.ssb-field-label { flex:0 0 auto; color:var(--ssb-text-sub); font-size:12px; }.ssb-root .ssb-inline-form input { min-height:28px; padding:4px 8px; font-size:12px; }.ssb-input-num { width:112px; }.ssb-input-group,.ssb-input-alias { width:168px; }.ssb-form-hint { margin:0; color:var(--ssb-text-dim); font-size:11px; }.ssb-form-error { color:var(--ssb-text-sub); font-size:11px; }.ssb-seg { display:inline-flex; height:28px; border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-sm); overflow:hidden; background:var(--ssb-bg); }.ssb-seg-opt { border:0; background:transparent; color:var(--ssb-text-sub); font:inherit; font-size:12px; padding:0 10px; cursor:pointer; transition:background .15s; }.ssb-seg-opt + .ssb-seg-opt { border-left:1px solid var(--ssb-border); }.ssb-seg-opt:hover { background:var(--dsw-alias-interactive-bg-hover); }.ssb-seg-opt.ssb-seg-on { background:var(--ssb-accent-wash); color:var(--ssb-accent); font-weight:500; }
.ssb-settings-head { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; flex-wrap:wrap; }.ssb-settings-intro { min-width:0; display:grid; gap:6px; }.ssb-settings-intro p { margin:0; }
/* 推荐配置检查结果: 顶部一块, 失败逐条列出; 只读, 与应用配置的写入互不影响 */
.ssb-check-report { margin:16px 0 0; padding:12px 16px; border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-md); background:var(--ssb-bg-sub); }
.ssb-check-head { display:flex; align-items:baseline; gap:12px; flex-wrap:wrap; }
.ssb-check-groups { display:flex; gap:6px; flex-wrap:wrap; margin:8px 0 0; }
.ssb-check-group { padding:1px 8px; border-radius:999px; background:var(--ssb-bg-muted); color:var(--ssb-text-sub); font-size:11px; line-height:18px; }
.ssb-check-bad { color:var(--ssb-danger); background:color-mix(in srgb, var(--ssb-danger) 12%, transparent); }
.ssb-check-failures { margin:8px 0 0; padding-left:18px; color:var(--ssb-text-sub); font-size:12px; line-height:20px; }
.ssb-provider-head { display:flex; align-items:flex-end; justify-content:space-between; gap:12px; flex-wrap:wrap; }.ssb-provider-adapter { flex:0 0 240px; }.ssb-provider-switches { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }.ssb-provider-desc { margin:8px 0 0; }.ssb-provider-advanced { margin-top:8px; }.ssb-provider-advanced > summary { cursor:pointer; }
/* 摘要行: 数据源与市场默认收成一行, 点开才展开编辑区 */
.ssb-provider, .ssb-market-row { border-bottom:1px solid var(--ssb-border); }
.ssb-provider-toggle, .ssb-market-toggle { display:grid; align-items:center; gap:12px; width:100%; padding:12px 4px; background:none; border:0; color:inherit; font:inherit; text-align:left; cursor:pointer; }
.ssb-provider-toggle { grid-template-columns:10px minmax(96px,auto) minmax(88px,auto) minmax(0,1fr) minmax(88px,auto) 42px; }
.ssb-market-toggle { grid-template-columns:minmax(88px,auto) 52px minmax(0,1fr) minmax(72px,auto) 42px; }
.ssb-provider-toggle:hover, .ssb-market-toggle:hover { background:var(--ssb-hover); }
.ssb-provider-toggle:focus-visible, .ssb-market-toggle:focus-visible { outline:2px solid var(--ssb-accent); outline-offset:-2px; }
.ssb-provider-toggle[aria-expanded="true"], .ssb-market-toggle[aria-expanded="true"] { border-bottom:1px solid var(--ssb-border); }
.ssb-provider-id { font-weight:600; }.ssb-provider-adapter-name { font-size:12px; }.ssb-provider-scope { font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }.ssb-provider-kind { font-size:12px; text-align:right; }.ssb-provider-edit, .ssb-market-edit { font-size:12px; color:var(--ssb-accent); text-align:right; }
.ssb-provider-body, .ssb-market-body { padding:4px 4px 16px; display:grid; gap:12px; }
.ssb-market-name { font-weight:600; }.ssb-market-code { font-size:11px; color:var(--ssb-text-sub); }.ssb-market-caps { font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }.ssb-market-back { font-size:12px; color:var(--ssb-text-sub); text-align:right; }
.ssb-market-list { display:grid; }
/* 单元格式: 能力选择 + 单项探针按钮 + 结果徽标 */
.ssb-route-cell-probe { display:grid; grid-template-columns:minmax(0,1fr); gap:4px; align-content:start; }
.ssb-route-cell-main { display:grid; gap:2px; }
.ssb-probe { font:inherit; font-size:11px; padding:2px 6px; border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-sm); background:var(--ssb-bg); color:var(--ssb-text-sub); cursor:pointer; }
.ssb-probe:hover:not(:disabled) { color:var(--ssb-text); border-color:var(--ssb-accent); }
.ssb-probe:disabled { opacity:.6; cursor:progress; }
.ssb-probe-result { font-size:11px; font-variant-numeric:tabular-nums; }
.ssb-probe-ok { color:var(--ssb-ok); }
.ssb-probe-bad { color:var(--ssb-danger); }
.ssb-market-head { display:grid; grid-template-columns:minmax(88px,auto) 52px minmax(0,1fr) minmax(72px,auto) 42px; gap:12px; padding:0 4px 6px; font-size:11px; color:var(--ssb-text-dim); border-bottom:1px solid var(--ssb-border); }
.ssb-section-foot { display:grid; gap:6px; padding:12px 0; }.ssb-section-foot p { margin:0; }
.ssb-route-advanced { display:grid; gap:8px; padding-top:8px; border-top:1px solid var(--ssb-border); }
.ssb-kline { margin:16px 0; }.ssb-kline-toolbar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px; }.ssb-kline-meta { margin-left:auto; color:var(--ssb-text-sub); font-size:12px; white-space:nowrap; }
/* 图例: 均线/成本的数值只在这里出现, 图面不铺文字标签 */
.ssb-kline-legend { display:flex; flex-direction:column; gap:4px; margin:0 0 8px; font-size:11px; color:var(--ssb-text-sub); font-family:var(--ds-font-family-code); font-variant-numeric:tabular-nums; }
.ssb-legend-row { display:flex; flex-wrap:wrap; align-items:baseline; gap:12px; }
.ssb-legend-label { color:var(--ssb-text-dim); margin-right:4px; }
.ssb-legend-cost { color:var(--ssb-chart-cost); }.ssb-legend-target { color:var(--ssb-chart-target); }
.ssb-legend-pct { margin-left:4px; }
/* 图例指标色与图表 series 色板一一对应(图表侧只能吃具体色值, 无法引用主题变量) */
.ssb-ma-0 { color:var(--ssb-chart-ma-fast); }.ssb-ma-1 { color:var(--ssb-chart-ma-mid); }.ssb-ma-2 { color:var(--ssb-chart-ma-slow); }.ssb-ma-3 { color:var(--ssb-chart-ma-long); }
.ssb-ema { color:var(--ssb-chart-ema); }
.ssb-mavol-0 { color:var(--ssb-chart-mavol-fast); }.ssb-mavol-1 { color:var(--ssb-chart-mavol-slow); }
.ssb-boll-0 { color:var(--ssb-chart-boll-mid); }.ssb-boll-1 { color:var(--ssb-chart-boll-rail); }.ssb-boll-2 { color:var(--ssb-chart-boll-rail); }
.ssb-bbi { color:var(--ssb-chart-bbi); }
.ssb-menu-title { padding:8px 8px 2px; font-size:11px; color:var(--ssb-text-dim); }.ssb-kline-holder { height:340px; border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-sm); }
/* 手画价格线: 菜单里是可读列表, 图上只有线本身与轴上的价位 */
.ssb-line-add { padding:2px 4px; }
.ssb-line-add .ssb-button { width:100%; min-height:28px; font-size:12px; }
.ssb-line-list { display:flex; flex-direction:column; gap:2px; padding:2px 0; }
.ssb-line-row { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:0 4px 0 8px; font-size:12px; font-variant-numeric:tabular-nums; }
.ssb-line-price { color:var(--ssb-text); font-family:var(--ds-font-family-code); }
.ssb-line-row .ssb-button { min-height:24px; padding:0 8px; }
.ssb-line-clear.ssb-button { color:var(--ssb-text-sub); }
.ssb-menu-hint { padding:4px 8px 2px; font-size:11px; line-height:1.5; color:var(--ssb-text-dim); }
.ssb-kline-chart { position:relative; }
/* 量副图与 K 线之间的分隔: LWC 只画一像素, 自己叠一条两像素的实线压住它 */
.ssb-pane-divider { position:absolute; left:0; right:0; height:2px; background:var(--ssb-chart-separator); pointer-events:none; z-index:2; }
/* 十字线读数: 贴光标右上, 指针穿透, 不挡拖动时间轴 */
.ssb-kline-tip { position:absolute; z-index:3; width:200px; padding:8px 10px; border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-md); background:var(--ssb-bg-sub); box-shadow:var(--dsw-shadow-lv3); font-size:12px; line-height:1.5; color:var(--ssb-text-sub); font-family:var(--ds-font-family-code); font-variant-numeric:tabular-nums; pointer-events:none; }
.ssb-kline-tip-time { color:var(--ssb-text); }.ssb-kline-skeleton { height:340px; border:1px dashed var(--ssb-border); border-radius:var(--ssb-radius-sm); display:flex; align-items:center; justify-content:center; color:var(--ssb-text-sub); margin-bottom:8px; }
.ssb-detail-grid { display:grid; grid-template-columns:minmax(0,1fr) 240px; gap:16px; align-items:start; }.ssb-detail-side { min-width:0; }.ssb-detail-side .ssb-facts { grid-template-columns:auto minmax(0,1fr); gap:6px 12px; }.ssb-detail-side .ssb-facts dt { white-space:nowrap; }
.ssb-empty { padding:48px 16px; color:var(--ssb-text-sub); text-align:center; font-size:14px; }.ssb-banner { border:1px solid var(--ssb-border); border-left:3px solid var(--ssb-warn); border-radius:var(--ssb-radius-sm); padding:12px; margin:12px 0; display:flex; align-items:center; gap:12px; flex-wrap:wrap; }.ssb-banner-ok { border-left-color:var(--ssb-ok); }.ssb-error { border-left-color:var(--ssb-danger); }.ssb-banner-floating { position:fixed; top:12px; left:50%; transform:translateX(-50%); z-index:80; width:min(720px,92vw); margin:0; background:var(--ssb-bg); box-shadow:var(--dsw-shadow-lv3); }.ssb-banner p { margin:0; }.ssb-search-view,.ssb-info-view,.ssb-flow-view { max-width:760px; border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-md); background:var(--ssb-bg); padding-bottom:4px; }
/* 云图: 嵌入第三方站点, 整块面板就是一张图, 不再给它加标题行 */
.ssb-flow-view { max-width:none; padding:0; border:0; background:transparent; display:flex; flex-direction:column; height:100%; }
/* 图要吃掉除底部一行以外的全部高度: 写死高度会让图只露出顶上一条 */
.ssb-flow-embed { flex:1; min-height:var(--ssb-flow-min-h); display:flex; }
.ssb-flow-frame { display:block; width:100%; height:100%; border:0; }
.ssb-flow-foot { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:6px 12px; font-size:12px; }
.ssb-flow-open { font-size:12px; color:var(--ssb-accent); }
/* 快讯: 时间是等宽数字的窄列, 标题占满剩余宽度, 原文链接贴右; 重要条目只加粗不换色, 避免与涨跌色混淆 */
.ssb-info-list { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; }
.ssb-info-row { display:flex; align-items:flex-start; gap:12px; padding:10px 0; border-top:.5px solid var(--ssb-border); }.ssb-info-row:first-child { border-top:0; }
.ssb-info-time { flex:0 0 auto; color:var(--ssb-text-dim); font-size:11px; line-height:20px; }
.ssb-info-body { flex:1 1 auto; min-width:0; display:flex; flex-direction:column; gap:2px; }
.ssb-info-title { margin:0; font-size:13px; line-height:20px; }
.ssb-info-important .ssb-info-title { font-weight:600; }
.ssb-info-link { flex:0 0 auto; color:var(--ssb-accent); font-size:11px; line-height:20px; }.ssb-panel-head { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:16px; border-bottom:.5px solid var(--ssb-border); flex-wrap:wrap; }.ssb-panel-head h2 { font-size:16px; margin:0; }.ssb-panel-body { padding:16px; display:flex; flex-direction:column; gap:12px; }.ssb-form-row { display:flex; gap:12px; align-items:flex-end; flex-wrap:wrap; }.ssb-form-row > .ssb-field { flex:0 0 176px; }.ssb-search-label { display:grid; gap:8px; margin-top:20px; }.ssb-form-row > .ssb-search-label { flex:1 1 300px; margin-top:0; }.ssb-results { display:grid; gap:8px; margin:16px; }.ssb-candidate { padding:10px 12px; display:flex; justify-content:space-between; align-items:center; gap:12px; background:transparent; border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-sm); color:var(--ssb-text); font:inherit; cursor:pointer; }.ssb-candidate:hover { border-color:var(--ssb-accent); }.ssb-candidate.ssb-selected { background:var(--ssb-accent-wash); border-color:var(--ssb-accent); }.ssb-peek { display:flex; flex:1; flex-direction:column; gap:2px; text-align:left; cursor:pointer; min-width:0; background:none; border:0; padding:0; font:inherit; color:inherit; }.ssb-peek:hover strong { text-decoration:underline; }.ssb-provider { border:1px solid var(--ssb-border); border-radius:var(--ssb-radius-md); padding:16px; margin:12px 0; min-width:0; }.ssb-provider legend { padding:0 6px; color:var(--ssb-text-sub); }.ssb-provider details { grid-column:1 / -1; }.ssb-provider summary { cursor:pointer; }.ssb-reqlog { margin:8px 0 0; padding:0 0 0 18px; color:var(--ssb-text-sub); }.ssb-form-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px; }.ssb-route-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(132px,1fr)); gap:12px; }.ssb-route-cell { display:grid; gap:6px; min-width:0; }.ssb-route-cell-label { color:var(--ssb-text-sub); font-size:11px; }.ssb-route-cell select { width:100%; min-width:0; }.ssb-route-advanced { margin-top:12px; }.ssb-route-advanced > summary { cursor:pointer; }.ssb-route-tune { display:flex; align-items:flex-end; gap:12px; flex-wrap:wrap; padding:8px 0; border-top:1px solid var(--ssb-border); }.ssb-route-tune-label { min-width:32px; color:var(--ssb-text-sub); }.ssb-route-delay { flex:0 0 120px; }
.ssb-switch { display:inline-flex; align-items:center; gap:8px; cursor:pointer; position:relative; }.ssb-switch input[type="checkbox"] { position:absolute; opacity:0; width:1px; height:1px; }.ssb-switch__track { display:inline-flex; flex-shrink:0; align-items:center; width:34px; height:19px; padding:3px; border-radius:999px; background:var(--ssb-bg-muted); border:1px solid var(--ssb-border); transition:background .15s ease; }.ssb-switch__thumb { width:13px; height:13px; border-radius:50%; background:var(--ssb-text-sub); transition:transform .15s ease; }.ssb-switch input[type="checkbox"]:checked + .ssb-switch__track { background:var(--ssb-accent); }.ssb-switch input[type="checkbox"]:checked + .ssb-switch__track .ssb-switch__thumb { transform:translateX(13px); background:var(--ssb-bg); }.ssb-switch input[type="checkbox"]:focus-visible + .ssb-switch__track { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:2px; }.ssb-switch input[type="checkbox"]:disabled + .ssb-switch__track { opacity:.5; cursor:not-allowed; }.ssb-switch:hover .ssb-switch__track { border-color:var(--ssb-accent); }
@media(max-width:720px) { .ssb-detail-grid { grid-template-columns:minmax(0,1fr); } }
@media(max-width:959px) { .ssb-page { padding:16px; } }
@media(max-width:479px) { .ssb-page { padding:12px; }.ssb-topbar { flex-wrap:wrap; gap:8px; }.ssb-table td,.ssb-table th { padding:8px; }.ssb-form-grid { grid-template-columns:minmax(0,1fr); }.ssb-detail-price { font-size:24px; }.ssb-button { min-height:36px; }.ssb-section-head { padding:12px; }.ssb-listbar { padding:0 12px; } }
@media(prefers-reduced-motion:reduce) { .ssb-root * { transition:none; } }
`
    function StockPage({ runtime, layout }) {
      const state = React.useSyncExternalStore(runtime.subscribe, runtime.getSnapshot, runtime.getSnapshot), { data, view } = state
      // 盯盘开关提到主导航: 它是这张面板最常被打开的东西, 收进「更多」等于藏起来
      const [floating, setFloating] = usePref(FLOAT_KEY, FLOAT_DEFAULT)
      const prefError = usePrefError()
      const unconfirmed = (state.pendingWrites || []).filter(row => row.status !== 'sending')
      const root = React.useRef(null)
      React.useEffect(() => {
        const node = view.view === 'search' ? root.current?.querySelector('input[type="search"]') : view.view === 'list' && view.focusId ? [...(root.current?.querySelectorAll('.ssb-stock-name') || [])].find(n => n.dataset.securityId === view.focusId) : root.current?.querySelector('h2')
        if (node?.tagName === 'H2') node.setAttribute('tabindex', '-1'); node?.focus({ preventScroll: true })
      }, [view.view])
      return h('div', { className: `ssb-root${data?.control?.preferences?.colorMode === 'green-up' ? ' ssb-green-up' : ''}`, ref: root },
        React.createElement('style', { 'data-plugin': '@mzzsfy/dsh-stock-assistant', dangerouslySetInnerHTML: { __html: CSS } }),
        h('div', { className: 'ssb-page' },
          // 面板身份由侧栏入口与页签承担, 标题只留给读屏: 顶部不再有一条标题带把行情往下压
          h('div', { className: 'ssb-topbar' },
            h('h1', { className: 'ssb-sr-only' }, '股票'),
            h('nav', { className: 'ssb-tablist', 'aria-label': '股票视图' },
              h('button', { type: 'button', className: 'ssb-tab' + (view.view === 'list' ? ' ssb-tab-on' : ''), 'aria-current': view.view === 'list' ? 'page' : undefined, onClick: () => runtime.updateView({ view: 'list' }) }, '自选'),
              h('button', { type: 'button', className: 'ssb-tab' + (view.view === 'browse' ? ' ssb-tab-on' : ''), 'aria-current': view.view === 'browse' ? 'page' : undefined, onClick: () => runtime.updateView({ view: 'browse' }) }, '市场'),
              h('button', { type: 'button', className: 'ssb-tab' + (view.view === 'search' ? ' ssb-tab-on' : ''), 'aria-current': view.view === 'search' ? 'page' : undefined, onClick: () => runtime.updateView({ view: 'search' }) }, '搜索'),
              h('button', { type: 'button', className: 'ssb-tab' + (view.view === 'info' ? ' ssb-tab-on' : ''), 'aria-current': view.view === 'info' ? 'page' : undefined, onClick: () => runtime.updateView({ view: 'info' }) }, '快讯'),
              h('button', { type: 'button', className: 'ssb-tab' + (view.view === 'flow' ? ' ssb-tab-on' : ''), 'aria-current': view.view === 'flow' ? 'page' : undefined, onClick: () => runtime.updateView({ view: 'flow' }) }, '云图')),
            h('div', { className: 'ssb-topbar-actions' },
              h(Button, { disabled: !data || state.busy.refresh, onClick: quiet(() => runtime.refresh()) }, state.busy.refresh ? '刷新中…' : '刷新'),
              h(Button, { primary: floating.open, 'aria-pressed': floating.open, onClick: () => setFloating({ open: !floating.open }) }, floating.open ? '收起盯盘' : '悬浮盯盘'),
              h('div', { className: 'ssb-more', style: { position: 'relative' } }, h(Button, { 'aria-label': '更多操作', 'aria-expanded': !!view.menuOpen, onClick: () => runtime.updateView({ menuOpen: !view.menuOpen }) }, '更多'), view.menuOpen ? h('div', { className: 'ssb-menu', style: { position: 'absolute', right: 0, top: 'calc(100% + 4px)', background: 'var(--ssb-bg)', border: '1px solid var(--ssb-border)', borderRadius: 'var(--ssb-radius-md)', padding: '8px', display: 'flex', flexDirection: 'column', gap: '4px', zIndex: 10, minWidth: '140px' }, role: 'menu' },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 8px' } }, h(Toggle, { label: '暂停采集', checked: state.paused, onChange: runtime.setPaused })),
                h('div', { className: 'ssb-muted', style: { padding: '0 8px', fontSize: '11px' } }, `${(data?.control?.providers || []).filter(p => p.enabled).length}/${(data?.control?.providers || []).length} 源启用${state.data?.klineReady ? ` · K线 ${Object.keys(state.data.klineReady).length} 市场` : ''}`),
                // 备份入口: 导出下载一份 JSON, 导入读本地文件并整体合并
                h(Button, { disabled: state.busy.write, onClick: quiet(async () => {
                  const file = await runtime.exportPortfolio()
                  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }))
                  const anchor = document.createElement('a')
                  anchor.href = url; anchor.download = `dsh-stock-portfolio-${new Date().toISOString().slice(0, 10)}.json`
                  anchor.click(); URL.revokeObjectURL(url)
                  runtime.updateView({ menuOpen: false })
                }) }, '导出自选'),
                h(Button, { disabled: state.busy.write, onClick: quiet(() => {
                  const picker = document.createElement('input')
                  picker.type = 'file'; picker.accept = 'application/json,.json'
                  picker.onchange = () => {
                    const chosen = picker.files?.[0]
                    if (!chosen) return
                    chosen.text().then(text => {
                      const file = JSON.parse(text)
                      return runtime.importPortfolio(file)
                    }).then(() => runtime.updateView({ menuOpen: false }))
                      // 格式错误必须说清: 静默失败会让用户以为导入成功了
                      .catch(e => runtime.updateView({ menuOpen: false, error: e?.message || '导入失败' }))
                  }
                  picker.click()
                }) }, '导入自选'),
                h(Button, { onClick: () => { runtime.updateView({ view: 'list', overlay: 'settings', menuOpen: false }) } }, '设置'),
                h(Button, { onClick: () => { runtime.updateView({ menuOpen: false }); layout.selectPanel(null) } }, '返回对话')) : null))),
          // 浮层(z-index 60)盖住页面后, 普通文档流里的错误横幅会被压在下面: 保存 409/500 用户完全看不到。
          // 浮层打开时把横幅提到浮层之上固定在顶部, 关掉浮层恢复文档流布局。
          unconfirmed.length ? h('div', { className: `ssb-banner${view.overlay ? ' ssb-banner-floating' : ''}`, role: 'status' }, ...unconfirmed.map(row => h('div', { key: row.id, className: 'ssb-toolbar' },
            `${row.label}写入${row.status === 'pending' ? '已受理，等待结果' : '结果未知'}（${row.id}）`,
            h(Button, { disabled: row.querying, onClick: () => runtime.reconcileWrites() }, '查询结果'),
            row.status === 'unknown' ? h(Button, { disabled: row.querying, onClick: () => runtime.stopTrackingWrite(row.id) }, '已人工核对，结束追踪') : null))) : null,
          state.error && !(state.errorCode === 'WRITE_UNCONFIRMED' && unconfirmed.length) ? h('div', { className: `ssb-banner ssb-error${view.overlay && !unconfirmed.length ? ' ssb-banner-floating' : ''}`, role: 'alert' }, state.error, h(Button, { onClick: () => runtime.updateView({ view: 'list', overlay: 'settings' }) }, '检查设置'), h(Button, { onClick: () => runtime.clearError() }, '关闭')) : null,
          // 数据面错误(后台快照失败)与操作错误分开: 下一次快照成功自动消失, 也可手动关闭;
          // 它不抢浮层之上的位置, 避免与操作错误横幅叠在同一坐标
          state.dataError ? h('div', { className: 'ssb-banner ssb-error', role: 'alert' }, state.dataError, h(Button, { onClick: () => runtime.clearDataError() }, '关闭')) : null,
          prefError ? h('div', { className: 'ssb-banner ssb-error', role: 'alert' }, prefError, h(Button, { onClick: clearPrefError }, '关闭')) : null,
          state.view.notice ? h('div', { className: 'ssb-banner', role: 'status' }, state.view.notice, h(Button, { onClick: () => runtime.updateView({ notice: '' }) }, '知道了')) : null,
          data?.ensureError ? h('div', { className: 'ssb-banner', role: 'status' }, `后台目录同步失败：${data.ensureError.message}。可在设置中手动同步。`, h(Button, { onClick: () => runtime.updateView({ view: 'list', overlay: 'settings' }) }, '前往设置')) : null,
          state.paused ? h('div', { className: 'ssb-banner', role: 'status' }, '自动采集已暂停，保留当前行情。', h(Button, { onClick: () => runtime.setPaused(false) }, '恢复采集')) : null,
          state.undo && state.undo.until > Date.now() ? h('div', { className: 'ssb-banner', role: 'status' }, '已移除自选。', h(Button, { disabled: state.busy.write, onClick: quiet(() => runtime.mutate('restore', { removeOperationId: state.undo.removeOperationId })) }, '撤销')) : null,
          !data ? h('div', { className: 'ssb-empty', role: 'status' }, '正在加载股票工具…') : view.view === 'search' ? h(SearchView, { runtime, state }) : view.view === 'browse' ? h(BrowseView, { runtime, state }) : view.view === 'info' ? h(InfoView, { runtime, state }) : view.view === 'flow' ? h(FlowView, { runtime, state }) : h('div', { className: 'ssb-content' }, h(Watchlist, { runtime, state })),
          data && view.overlay ? h(Overlay, { runtime, state, layout }) : null))
    }
    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        if (!ctx.slots?.inject || !ctx.layout?.panelInfo?.subscribe) return
        const bus = tools.setupCommonTools(ctx)
        const runtime = createPageRuntime({ layout: ctx.layout, bus, tools })
        ctx.effect(() => () => runtime.dispose(), 'stock-assistant page runtime')
        // 悬浮盯盘单独挂到 body: 它要在切走面板后继续存在, 不能跟着面板插槽一起卸载
        ctx.effect(() => {
          // 无 DOM 的宿主环境(测试/SSR)直接跳过, 不能让挂载失败连累面板注册
          const body = globalThis.document?.body
          if (!body) return () => {}
          const host = globalThis.document.createElement('div')
          host.className = 'ssb-float-root'
          body.appendChild(host)
          let root = null
          try { root = require('react-dom/client').createRoot(host) } catch { host.remove(); return () => {} }
          root.render(h(FloatingTicker, { runtime }))
          return () => { try { root.unmount() } catch {} host.remove() }
        }, 'stock-assistant floating ticker')
        ctx.effect(() => {
          const disposers = [
            ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, () => h(StockPage, { runtime, layout: ctx.layout }))),
            ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, label: '股票' }, props => h(PanelIcon, props))),
          ]
          return () => { for (const stop of disposers.reverse()) stop() }
        }, 'stock-assistant main panel')
      },
      __testing: { FLOW_CLOUD_URL, FLOW_MIN_H, Slider, createPageRuntime, StockPage, SettingsView, Watchlist, InfoView, FlowView, BrowseView, FloatingTicker, FloatHeader, FloatMenu, FloatBall, FloatMini, FloatPicker, FloatList, FloatChart, FloatFoot, KlineView, Sparkline, Select, Detail, ConfirmRemoveDialog, dropdownPlacement, dragOrder, quiet, seriesMA, seriesEMA, seriesBoll, seriesBBI, seriesMAVOL, volumeBarPoints, trendAxis, ratioText, percentText, MAVOL_WINDOWS, readPref, writePref, subscribePref, LWC_LOAD_TIMEOUT_MS, klineKeyOf, klineShipPlan, klineViewportOf, applyKlineViewport, chartOptions, KLINE_HISTORY_LIMIT, KLINE_INITIAL_BARS, finiteOr, formatAmount, toneClass, priceTextOf, tagTabs, resolveTab, costBaseOf, costPlOf, positionRowsOf, summarizePositionsClient, markPct, QUIET_STATES, floatPollDelay, floatIntervalOf, floatFontOf, FLOAT_INTERVALS, FLOAT_FALLBACK_SECONDS, timestampOf, floatFreshness, priceTimeOf, clockText, staleAfter, markAlertOf, markAlertText, deliverMarkAlert, floatSampleSpacing, createJumpDetector, jumpAlertText, JUMP_DEFAULTS, scaleOf, JUMP_PREF_KEY, JUMP_PREF_DEFAULT, sensitivityConfig, sensitivityLines, normalizeSensitivity, JUMP_SENSITIVITY, sparkIndexAt, candleTimeText, quoteTipLines, crosshairTipLines, crosshairTimeText, timeKeyOf, crosshairTipStyle, sparkRangeOf, sparkTicksOf, sparkWindowOf, sparkZoomOf, sparkPanOf, sparkNormalizeOf, sparkFollowOf, seriesPaintPlan, sanitizeCandles, themeSignature, ensureLwc, clampFloatPlacement, ballPlacement, FLOAT_MARGIN, FLOAT_WIDTH, FLOAT_HEIGHT, FLOAT_DRAG_THRESHOLD, FLOAT_EDGE_SNAP, FLOAT_BALL_HEIGHT, routesForProviders, routesForAdapter, routesForAdapters, providerChangeDraft, settingsSavePayload, pruneDeniedTargets, CHECK_CAPABILITIES, summarizeRecommendedCheck, selectEntries, offlineText, offlinePrefix, floatReadout, PRICE_LINES_KEY, PRICE_LINES_MAX, PRICE_LINE_HIT_PX, AXIS_CLICK_SLOP_PX, roundPrice, nextLineId, normalizeLines, linesOf, addLine, moveLine, removeLine, lineAt, onPriceAxis, priceScaleMode, rangeExtremes, overlayOptions, guideLineOptions, createGuideInteractions },
    }
  },
})
