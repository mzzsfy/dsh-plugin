import assert from 'node:assert/strict'

// strictEqual 失败时 Node 会深度展开可枚举的 React Fiber，连自定义消息也挡不住。
// 仍按对象身份比较，只有失败时才生成摘要；不改全局 assert 或真实 DOM。
const isNode = value => typeof value?.nodeType === 'number' && typeof value.nodeName === 'string'

function describe(value) {
  if (!isNode(value)) return value == null ? String(value) : typeof value
  const label = value.getAttribute?.('data-field') ?? value.getAttribute?.('data-role') ?? value.id
  return `<${value.nodeName.slice(0, 64)}${label ? ` ${label.slice(0, 80)}` : ''}>`
}

function compare(negated) {
  const check = negated ? assert.notEqual : assert.equal
  return (actual, expected, message) => {
    if (!isNode(actual) && !isNode(expected)) return check(actual, expected, message)
    if (Object.is(actual, expected) !== negated) return
    const relation = negated ? '不应是同一节点' : '应是同一节点'
    assert.fail(`${message ? `${message}: ` : ''}${describe(actual)} 与 ${describe(expected)} ${relation}`)
  }
}

const equal = compare(false)
const notEqual = compare(true)
export default { ...assert, equal, strictEqual: equal, notEqual, notStrictEqual: notEqual }
