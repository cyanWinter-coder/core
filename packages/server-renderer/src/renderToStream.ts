import {
  type App,
  type VNode,
  createApp,
  createVNode,
  ssrContextKey,
  ssrUtils,
} from '@vue/runtime-dom'
import { isFunction, isPromise, isString } from '@vue/shared'
import {
  type SSRBuffer,
  type SSRContext,
  type SSRRenderLifecycle,
  ensureRenderLifecycle,
  renderComponentVNode,
} from './render'
import type { Readable, Writable } from 'node:stream'
import {
  cleanupFailedRender,
  resolveTeleports,
  stopWatchers,
} from './renderToString'

const { isVNode } = ssrUtils

export interface SimpleReadable {
  push(chunk: string | null): void | Promise<void>
  destroy(err: any): void
  /**
   * Optional disconnect hook for custom stream implementations. The render
   * calls this once when it starts so the stream can notify it when the
   * consumer goes away (e.g. the request was aborted).
   * @internal
   */
  onDisconnect?(callback: () => void): void
}

async function unrollBuffer(
  buffer: SSRBuffer,
  stream: SimpleReadable,
  lifecycle: SSRRenderLifecycle,
): Promise<void> {
  if (buffer.hasAsync) {
    for (let i = 0; i < buffer.length; i++) {
      // A disconnected stream must not keep producing later segments.
      if (lifecycle.aborted) return
      let item = buffer[i]
      if (isPromise(item)) {
        item = await item
      }
      // The await above may have outlived a client disconnect.
      if (lifecycle.aborted) return
      if (isString(item)) {
        await stream.push(item)
      } else {
        await unrollBuffer(item, stream, lifecycle)
      }
    }
  } else {
    // sync buffer can be more efficiently unrolled without unnecessary await
    // ticks
    unrollBufferSync(buffer, stream, lifecycle)
  }
}

function unrollBufferSync(
  buffer: SSRBuffer,
  stream: SimpleReadable,
  lifecycle: SSRRenderLifecycle,
) {
  for (let i = 0; i < buffer.length; i++) {
    if (lifecycle.aborted) return
    const item = buffer[i]
    if (isString(item)) {
      stream.push(item)
    } else {
      // since this is a sync buffer, child buffers are never promises
      unrollBufferSync(item as SSRBuffer, stream, lifecycle)
    }
  }
}

/**
 * Bind the stream's disconnect signal to the render lifecycle. Built-in
 * streams wire their own close/cancel events explicitly; this covers custom
 * `SimpleReadable` implementations that expose either an `onDisconnect`
 * hook or an EventEmitter-like `on('close')`.
 */
function bindStreamDisconnect(
  stream: SimpleReadable,
  lifecycle: SSRRenderLifecycle,
): void {
  if (isFunction(stream.onDisconnect)) {
    stream.onDisconnect(() => lifecycle.abort())
    return
  }
  const emitter = stream as unknown as {
    on?: (event: string, listener: () => void) => unknown
  }
  if (typeof emitter.on === 'function') {
    emitter.on('close', () => lifecycle.abort())
  }
}

export function renderToSimpleStream<T extends SimpleReadable>(
  input: App | VNode,
  context: SSRContext,
  stream: T,
): T {
  if (isVNode(input)) {
    // raw vnode, wrap with app (for context)
    return renderToSimpleStream(
      createApp({ render: () => input }),
      context,
      stream,
    )
  }

  // rendering an app
  const vnode = createVNode(input._component, input._props)
  vnode.appContext = input._context
  // provide the ssr context to the tree
  input.provide(ssrContextKey, context)

  // The stream lifecycle lives on the render context so the render pipeline
  // and every stream adapter observe the same cancellation state.
  const lifecycle = ensureRenderLifecycle(context)
  bindStreamDisconnect(stream, lifecycle)

  let buffer: SSRBuffer | undefined

  // The render is fire-and-forget from the caller's perspective: the stream
  // itself is the output channel and errors are reported via `destroy`.
  // The pipeline is split into the render/unroll phase (whose failures run
  // the failed-render cleanup, matching renderToString) and the finalize
  // phase (watcher shutdown and the EOF chunk). Errors thrown while stopping
  // watchers have already run their cleanup inline, so they are only
  // forwarded to the stream and must not trigger a second cleanup pass.
  void (async () => {
    let reportedError: unknown
    let hasError = false

    try {
      try {
        buffer = await Promise.resolve(renderComponentVNode(vnode))
        await unrollBuffer(buffer, stream, lifecycle)

        if (lifecycle.aborted) {
          // The consumer disconnected while segments were still in flight.
          // Settle the remaining buffers and stop watchers, but never write
          // to the gone stream or report a render error to it.
          cleanupFailedRender(buffer, context)
          return
        }

        await resolveTeleports(context)

        if (lifecycle.aborted) {
          cleanupFailedRender(buffer, context)
          return
        }
      } catch (error) {
        cleanupFailedRender(buffer, context)
        reportedError = error
        hasError = true
      }

      if (!hasError) {
        try {
          stopWatchers(context)
          await stream.push(null)
        } catch (error) {
          reportedError = error
          hasError = true
        }
      }
    } finally {
      lifecycle.finish()
    }

    if (hasError && !lifecycle.aborted) {
      try {
        stream.destroy(reportedError)
      } catch {
        // The underlying stream may already be closed/destroyed.
      }
    }
  })()

  return stream
}

/**
 * @deprecated
 */
export function renderToStream(
  input: App | VNode,
  context: SSRContext = {},
): Readable {
  console.warn(
    `[@vue/server-renderer] renderToStream is deprecated - use renderToNodeStream instead.`,
  )
  return renderToNodeStream(input, context)
}

export function renderToNodeStream(
  input: App | VNode,
  context: SSRContext = {},
): Readable {
  const stream: Readable = __CJS__
    ? new (require('node:stream').Readable)({ read() {} })
    : null

  if (!stream) {
    throw new Error(
      `ESM build of renderToStream() does not support renderToNodeStream(). ` +
        `Use pipeToNodeWritable() with an existing Node.js Writable stream ` +
        `instance instead.`,
    )
  }

  const lifecycle = ensureRenderLifecycle(context)
  // The consumer destroys the Readable on disconnect; bind its close signal
  // to the render lifecycle so the pipeline stops producing segments.
  stream.on('close', () => lifecycle.abort())

  renderToSimpleStream(input, context, {
    push(content) {
      if (content != null) {
        stream.push(content)
      } else {
        stream.push(null)
      }
    },
    destroy(err) {
      stream.destroy(err)
    },
  })

  return stream
}

export function pipeToNodeWritable(
  input: App | VNode,
  context: SSRContext | undefined = {},
  writable: Writable,
): void {
  const lifecycle = ensureRenderLifecycle(context)
  // Client disconnects destroy the response/writable before the render ends.
  writable.on('close', () => lifecycle.abort())

  renderToSimpleStream(input, context, {
    push(content) {
      if (lifecycle.aborted) return
      if (content != null) {
        writable.write(content)
      } else {
        writable.end()
      }
    },
    destroy(err) {
      writable.destroy(err)
    },
  })
}

export function renderToWebStream(
  input: App | VNode,
  context: SSRContext = {},
): ReadableStream {
  if (typeof ReadableStream !== 'function') {
    throw new Error(
      `ReadableStream constructor is not available in the global scope. ` +
        `If the target environment does support web streams, consider using ` +
        `pipeToWebWritable() with an existing WritableStream instance instead.`,
    )
  }

  const encoder = new TextEncoder()
  const lifecycle = ensureRenderLifecycle(context)

  return new ReadableStream({
    start(controller) {
      renderToSimpleStream(input, context, {
        push(content) {
          if (lifecycle.aborted) return
          if (content != null) {
            controller.enqueue(encoder.encode(content))
          } else {
            controller.close()
          }
        },
        destroy(err) {
          controller.error(err)
        },
      })
    },
    cancel() {
      // The consumer cancelled the stream (e.g. the client went away):
      // stop the render pipeline from producing further segments.
      lifecycle.abort()
    },
  })
}

export function pipeToWebWritable(
  input: App | VNode,
  context: SSRContext | undefined = {},
  writable: WritableStream,
): void {
  const writer = writable.getWriter()
  const encoder = new TextEncoder()

  // #4287 CloudFlare workers do not implement `ready` property
  let hasReady = false
  try {
    hasReady = isPromise(writer.ready)
  } catch (e: any) {}

  const lifecycle = ensureRenderLifecycle(context)

  // An early rejection/closure of the downstream writable means the consumer
  // is gone; abort the render instead of writing into a closed writer.
  const writableClosed = (writable as unknown as { closed?: Promise<void> })
    .closed
  writableClosed?.then(
    () => {
      // closed normally after the render finished
    },
    () => lifecycle.abort(),
  )

  renderToSimpleStream(input, context, {
    async push(content) {
      if (lifecycle.aborted) return
      try {
        if (hasReady) {
          await writer.ready
        }
        if (lifecycle.aborted) return
        if (content != null) {
          await writer.write(encoder.encode(content))
        } else {
          await writer.close()
        }
      } catch {
        // The downstream stream failed or was cancelled: treat it as a
        // disconnect and let the pipeline stop at the next boundary.
        lifecycle.abort()
      }
    },
    destroy(err) {
      // TODO better error handling?
      // eslint-disable-next-line no-console
      console.log(err)
      writer.close().catch(() => {})
    },
  })
}
