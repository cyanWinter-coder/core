import { EventEmitter } from 'node:events'
import { Writable } from 'node:stream'
import { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { Suspense, createApp, defineComponent, h } from 'vue'
import {
  pipeToNodeWritable,
  renderToNodeStream,
  renderToSimpleStream,
  renderToWebStream,
} from '../src'
import type { SSRContext } from '../src'

beforeEach(() => {
  // @ts-expect-error node web streams are available in the test runtime
  global.ReadableStream = NodeReadableStream
})

afterEach(() => {
  // @ts-expect-error restore global
  delete global.ReadableStream
})

const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms))

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function slowComponent(label: string, gate: { promise: Promise<void> }) {
  return defineComponent({
    name: `Slow${label}`,
    async setup() {
      await gate.promise
      return () => h('span', `slow-${label}`)
    },
  })
}

describe('SSR stream lifecycle binding', () => {
  test('custom stream disconnect aborts the context lifecycle and stops later segments', async () => {
    const gate = deferred<void>()
    const Slow = slowComponent('tail', gate)
    const App = defineComponent({
      render: () =>
        h('div', [h('span', 'head'), h(Slow), h('span', 'after-tail')]),
    })

    const chunks: string[] = []
    const stream = new EventEmitter() as any
    stream.push = vi.fn((chunk: string | null) => {
      if (chunk != null) chunks.push(chunk)
    })
    stream.destroy = vi.fn()

    const context: SSRContext = {}
    renderToSimpleStream(createApp(App), context, stream)

    await vi.waitFor(() => expect(chunks.join('')).toContain('head'))
    await tick()
    expect(chunks.join('')).not.toContain('slow-tail')

    // Simulate the consumer disconnecting through the stream's close signal.
    stream.emit('close')
    expect(context.__lifecycle?.aborted).toBe(true)

    gate.resolve()
    await tick(50)

    const output = chunks.join('')
    expect(output).toContain('head')
    // The pending segment and every segment after the disconnect are dropped.
    expect(output).not.toContain('slow-tail')
    expect(output).not.toContain('after-tail')
    // A disconnect is not a render error: destroy must not be called.
    expect(stream.destroy).not.toHaveBeenCalled()
  })

  test('renderToWebStream cancellation stops the pipeline and keeps the prefix', async () => {
    const gate = deferred<void>()
    const Slow = slowComponent('web', gate)
    const App = defineComponent({
      render: () => h('div', [h('span', 'head-web'), h(Slow)]),
    })

    const context: SSRContext = {}
    const stream = renderToWebStream(createApp(App), context)
    const reader = stream.getReader()
    const decoder = new TextDecoder()

    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(decoder.decode(first.value)).toContain('head-web')

    await reader.cancel()
    expect(context.__lifecycle?.aborted).toBe(true)

    gate.resolve()
    await tick(50)

    // The cancelled reader must not surface an error.
    await expect(reader.read()).resolves.toMatchObject({ done: true })
  })

  test('renderToNodeStream destroy on client disconnect reports no error and drops the tail', async () => {
    const gate = deferred<void>()
    const Slow = slowComponent('node', gate)
    const App = defineComponent({
      render: () => h('div', [h('span', 'head-node'), h(Slow)]),
    })

    const stream = renderToNodeStream(createApp(App))
    const chunks: string[] = []
    const onError = vi.fn()
    stream.on('data', (chunk: Buffer) => chunks.push(chunk.toString()))
    stream.on('error', onError)

    await vi.waitFor(() => expect(chunks.join('')).toContain('head-node'))
    stream.destroy()
    expect(stream.destroyed).toBe(true)

    gate.resolve()
    await tick(50)

    expect(onError).not.toHaveBeenCalled()
    expect(chunks.join('')).toContain('head-node')
    expect(chunks.join('')).not.toContain('slow-node')
  })

  test('pipeToNodeWritable destroyed by a disconnect stops writes and errors', async () => {
    const gate = deferred<void>()
    const Slow = slowComponent('writable', gate)
    const App = defineComponent({
      render: () => h('div', [h('span', 'head-writable'), h(Slow)]),
    })

    const writes: string[] = []
    const onError = vi.fn()
    const writable = new Writable({
      write(chunk, _encoding, callback) {
        writes.push(chunk.toString())
        callback()
      },
    })
    writable.on('error', onError)

    pipeToNodeWritable(createApp(App), {}, writable)

    await vi.waitFor(() => expect(writes.join('')).toContain('head-writable'))
    writable.destroy()

    gate.resolve()
    await tick(50)

    expect(onError).not.toHaveBeenCalled()
    expect(writes.join('')).toContain('head-writable')
    expect(writes.join('')).not.toContain('slow-writable')
  })

  test('a rejected segment after disconnect does not destroy the gone stream', async () => {
    const gate = deferred<void>()
    const Rejecting = defineComponent({
      async setup() {
        await gate.promise
        throw new Error('segment rejected after disconnect')
      },
    })
    const App = defineComponent({
      render: () =>
        h('div', [
          h('span', 'head-race'),
          h(Suspense, null, {
            default: h(Rejecting),
            fallback: h('div', 'fallback'),
          }),
        ]),
    })

    const chunks: string[] = []
    const destroy = vi.fn()
    const stream = new EventEmitter() as any
    stream.push = vi.fn((chunk: string | null) => {
      if (chunk != null) chunks.push(chunk)
    })
    stream.destroy = destroy

    const context: SSRContext = {}
    renderToSimpleStream(createApp(App), context, stream)
    await vi.waitFor(() => expect(chunks.join('')).toContain('head-race'))

    stream.emit('close')
    expect(context.__lifecycle?.aborted).toBe(true)

    gate.reject(new Error('segment rejected after disconnect'))
    await tick(50)

    // The channel is already gone: the rejection is cleaned up but must not
    // be forwarded to destroy (which would emit on a dead stream).
    expect(destroy).not.toHaveBeenCalled()
    expect(chunks.join('')).not.toContain('fallback')
    expect(
      'Unhandled error during execution of setup function',
    ).toHaveBeenWarned()
  })

  test('captured Suspense rejection writes exactly one comment segment and EOF', async () => {
    const Rejecting = {
      setup() {
        return Promise.reject('suspense failure')
      },
    }
    const App = defineComponent({
      errorCaptured: vi.fn(() => false),
      render() {
        return h(Suspense, null, {
          default: h(Rejecting as any),
          fallback: h('div', 'fallback-once'),
        })
      },
    })

    const pushes: Array<string | null> = []
    const destroy = vi.fn()
    renderToSimpleStream(
      createApp(App),
      {},
      {
        push(chunk) {
          pushes.push(chunk)
        },
        destroy(err) {
          destroy(err)
        },
      },
    )

    await vi.waitFor(() => expect(pushes).toContain(null))
    // One terminal segment only: the failed branch renders its comment,
    // followed by the EOF marker. No fallback is appended a second time.
    expect(pushes).toEqual(['<!---->', null])
    expect(destroy).not.toHaveBeenCalled()
  })

  test('unhandled Suspense rejection destroys the stream exactly once', async () => {
    const error = new Error('unhandled suspense rejection')
    const Rejecting = defineComponent({
      async setup() {
        await Promise.resolve()
        throw error
      },
    })
    const App = defineComponent({
      render: () =>
        h(Suspense, null, {
          default: h(Rejecting),
          fallback: h('div', 'fallback'),
        }),
    })

    const pushes: Array<string | null> = []
    const destroy = vi.fn()
    renderToSimpleStream(
      createApp(App),
      {},
      {
        push(chunk) {
          pushes.push(chunk)
        },
        destroy(err) {
          destroy(err)
        },
      },
    )

    await vi.waitFor(() => expect(destroy).toHaveBeenCalledTimes(1))
    expect(destroy).toHaveBeenCalledWith(error)
    expect(pushes).toEqual([])
    expect(
      'Unhandled error during execution of setup function',
    ).toHaveBeenWarned()
  })
})
