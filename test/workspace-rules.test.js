import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { apply as applyHost } from '../lib/index.js'

function find(node, match) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const result = find(child, match)
      if (result) return result
    }
  } else if (node && typeof node === 'object') {
    if (match(node)) return node
    return find(node.children, match)
  }
}

// 挂载设置组件并驱动按钮回调。请求交给插件实际注册的宿主路由。
function mountClient(source, fetch) {
  let section, cursor
  let effects = []
  const slots = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useRef: (initial) => slots[cursor++] ??= { current: initial },
    useState(initial) {
      const index = cursor++
      slots[index] ??= { value: initial }
      return [slots[index].value, (next) => {
        const slot = slots[index]
        slot.value = typeof next === 'function' ? next(slot.value) : next
      }]
    },
    useCallback: (fn) => slots[cursor++] ??= fn,
    useEffect(fn, deps) {
      const index = cursor++
      const previous = slots[index]
      if (!deps || !previous || deps.some((value, i) => !Object.is(value, previous[i]))) {
        effects.push(fn)
        slots[index] = deps
      }
    },
  }
  const window = { __ModuleLoader__: { load: ({ factory }) => factory(() => react).apply({
    effect: (fn) => fn(),
    locale: { register() {}, bind: () => (key) => key },
    slots: { inject: (_, fn) => fn(), register: (_, component) => { section = component } },
  }) } }
  runInNewContext(source, { window, fetch })
  const t = (key) => key
  return () => {
    cursor = 0
    effects = []
    const tree = section({ t })
    effects.forEach((fn) => fn())
    return tree
  }
}

test('workspace path alias can save and restore a hidden rule', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workspace-rules-'))
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = path.join(dir, 'host-home')
  t.after(async () => {
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
    await rm(dir, { recursive: true, force: true })
  })
  const ruleFile = path.join(dir, 'CLAUDE.local.md')
  await writeFile(ruleFile, '- 第一条\n- 第二条\n')
  const routes = new Map()
  const alias = dir + path.sep
  const registry = { list: () => [{ id: 'test', path: alias }] }
  const scope = {
    effect: (fn) => fn(),
    get: (key) => key === 'workspaceRegistry' ? registry : undefined,
    connection: { fetch: { register: (route) => routes.set(route.path, route.fetch) } },
  }
  applyHost({ inject: (keys, fn) => { if (keys[0] === 'connection') fn(scope) } })
  const requests = new Set()
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  const render = mountClient(source, (address, init) => {
    const url = new URL(address, 'http://localhost')
    const response = routes.get(url.pathname)(new Request(url, init))
    requests.add(response)
    void response.then(() => requests.delete(response))
    return response
  })
  async function settle() {
    do {
      await Promise.all(requests)
      await setImmediate()
    } while (requests.size)
    return render()
  }
  const hidden = (tree) => find(tree, (node) => node.props?.['aria-label'] === 'itemHide · itemLabel 1')
  const save = (tree) => find(tree, (node) => node.type === 'button' && node.children.includes('save'))

  render()
  let tree = await settle()
  assert.equal(hidden(tree).props.checked, false)
  hidden(tree).props.onChange({ target: { checked: true } })
  tree = render()
  assert.equal(save(tree).props.disabled, false, 'a successful read through a path alias must allow saving')
  save(tree).props.onClick()
  tree = await settle()
  assert.equal(await readFile(ruleFile, 'utf8'), '- 第二条\n')
  assert.equal(hidden(tree).props.checked, true)

  hidden(tree).props.onChange({ target: { checked: false } })
  tree = render()
  assert.equal(save(tree).props.disabled, false)
  save(tree).props.onClick()
  tree = await settle()
  assert.equal(await readFile(ruleFile, 'utf8'), '- 第一条\n- 第二条\n')
  assert.equal(hidden(tree).props.checked, false)
})
